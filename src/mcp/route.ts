import {
  API_PATH,
  AUTH_BASE_PATH,
  CONSENT_PATH,
  challenge,
  createMcpPages,
  DEVICE_PATH,
  isApiDoorPath,
  MCP_PATH,
  MCP_SCOPES,
  type McpPrincipal,
  type McpResourceConfig,
} from "@remit/mcp-server/app";
import { requireServiceTenant, type Tenant } from "../access";
import { MCP_BODY_MAX_BYTES, RATE_LIMIT_PERIOD_SECONDS } from "../api/host-limits";
import { API_ROOT } from "../api/paths";
import type { Env } from "../env";
import {
  payloadTooLarge,
  rateLimited,
  unauthorized,
  withinBodyLimit,
  withPartition,
} from "../http";
import { annotateLog, currentCorrelationId, log } from "../log";
import { tenantMail } from "../stubs";
import { serveApiDoor } from "./api-door";
import { mcpAuth, withConnectingIp } from "./auth";
import { bearerOf, verifyMcpBearer } from "./verify";

export const MCP_API_PATH = `${API_ROOT}/mcp`;

const AUTHORIZATION_SERVER_METADATA_PATH = "/.well-known/oauth-authorization-server";
const PROTECTED_RESOURCE_METADATA_PATH = "/.well-known/oauth-protected-resource";
const RESOURCE_METADATA_PATH = `${PROTECTED_RESOURCE_METADATA_PATH}${MCP_PATH}`;
const API_METADATA_PATH = `${PROTECTED_RESOURCE_METADATA_PATH}${API_PATH}`;

const PAGE_PATHS: ReadonlySet<string> = new Set([CONSENT_PATH, DEVICE_PATH]);

export const isMcpPagePath = (path: string): boolean => PAGE_PATHS.has(path);

/** A path that a person opens in a browser. */
export const isMcpBrowserPath = (path: string): boolean =>
  isMcpPagePath(path) || path === `${AUTH_BASE_PATH}/oauth2/authorize`;

export const isMcpMachinePath = (path: string): boolean =>
  path === MCP_PATH ||
  isApiDoorPath(path) ||
  path === AUTHORIZATION_SERVER_METADATA_PATH ||
  path === PROTECTED_RESOURCE_METADATA_PATH ||
  path === RESOURCE_METADATA_PATH ||
  path === API_METADATA_PATH ||
  path.startsWith(`${AUTH_BASE_PATH}/`);

const resourceConfig = (env: Env): McpResourceConfig => ({ origin: env.PUBLIC_ORIGIN });

const serveTools = async (
  request: Request,
  env: Env,
  tenant: Pick<Tenant, "tenantId" | "email">,
  principal: McpPrincipal,
  operator: boolean,
): Promise<Response> => {
  annotateLog({ tenantId: tenant.tenantId });
  const { success } = await env.TENANT_RATE_LIMIT.limit({ key: tenant.tenantId });
  if (!success) return rateLimited(RATE_LIMIT_PERIOD_SECONDS);
  return tenantMail(env, tenant.tenantId).mcp(
    request,
    principal,
    tenant.email,
    operator,
    currentCorrelationId(),
  );
};

export const serveMcpApi = async (request: Request, env: Env): Promise<Response> => {
  if (request.headers.has("authorization")) return unauthorized("use /mcp for an OAuth bearer");
  const result = await requireServiceTenant(request, env);
  if (!result.ok) {
    log.warn("mcp refused", { reason: result.reason });
    return unauthorized(result.reason);
  }
  const { tenant } = result;
  return withPartition(
    await serveTools(
      withConnectingIp(request),
      env,
      tenant,
      {
        userId: tenant.tenantId,
        scopes: MCP_SCOPES,
      },
      false,
    ),
    tenant.accountConfigId,
  );
};

const serveBearer = async (request: Request, env: Env): Promise<Response> => {
  const bearer = bearerOf(request);
  if (bearer === undefined) return challenge(resourceConfig(env), "unauthorized");
  const verified = await verifyMcpBearer(bearer, (await mcpAuth(env)).auth, env);
  if (!verified.ok) {
    log.warn("mcp refused", { reason: verified.reason });
    return challenge(resourceConfig(env), "invalid_token", verified.reason);
  }
  return serveTools(
    withConnectingIp(request),
    env,
    verified.tenant,
    verified.principal,
    verified.operator,
  );
};

const pages = async (request: Request, env: Env): Promise<Response> =>
  createMcpPages({
    origin: env.PUBLIC_ORIGIN,
    appUrl: env.PUBLIC_ORIGIN,
    authRoutes: (await mcpAuth(env)).routes,
  })(withConnectingIp(request));

export const serveMcpMachine = async (request: Request, env: Env): Promise<Response> => {
  const { pathname } = new URL(request.url);
  if (isApiDoorPath(pathname)) return serveApiDoor(request, env);
  const limited = await withinBodyLimit(request, MCP_BODY_MAX_BYTES);
  if (limited === undefined) return payloadTooLarge("The request", MCP_BODY_MAX_BYTES);
  return pathname === MCP_PATH ? serveBearer(limited, env) : pages(limited, env);
};

export const serveMcpPage = pages;
