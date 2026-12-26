import { deriveAccountConfigId } from "@remit/data-ports/id";
import {
  API_PATH,
  apiResource,
  createApiDoor,
  createBetterAuthTokenVerifier,
  MCP_READ_SCOPE,
} from "@remit/mcp-server/app";
import { RATE_LIMIT_PERIOD_SECONDS } from "../api/host-limits";
import { API_ROOT } from "../api/paths";
import { isContentPath, isExportPath, serveContent } from "../content/route";
import type { Env } from "../env";
import { rateLimited, refusedApiBody, unauthorized } from "../http";
import { annotateLog, currentCorrelationId } from "../log";
import { tenantMail } from "../stubs";
import { emailOfTenant } from "../tenant-email";
import { mcpAuth } from "./auth";
import { bearerOf } from "./verify";

const limited = async (
  env: Env,
  tenantId: string,
  serve: () => Promise<Response>,
): Promise<Response> => {
  annotateLog({ tenantId });
  const { success } = await env.TENANT_RATE_LIMIT.limit({ key: tenantId });
  return success ? serve() : rateLimited(RATE_LIMIT_PERIOD_SECONDS);
};

const serveApi = async (request: Request, env: Env, tenantId: string): Promise<Response> => {
  const email = await emailOfTenant(env.DB, tenantId);
  if (email === undefined) return unauthorized("this person has no recorded email");
  const url = new URL(request.url);
  url.pathname = `${API_ROOT}${url.pathname}`;
  return tenantMail(env, tenantId).commandLineApi(
    new Request(url, request),
    { kind: "user", accountConfigId: deriveAccountConfigId(tenantId), sub: tenantId, email },
    currentCorrelationId(),
  );
};

const lacksRead = (): Response =>
  Response.json(
    {
      code: "forbidden",
      message: `This sign-in lacks the permission ${MCP_READ_SCOPE}.`,
      details: { scope: MCP_READ_SCOPE },
    },
    { status: 403 },
  );

/** The way in for the remit command line, with a token that opens nothing else. */
export const serveApiDoor = async (request: Request, env: Env): Promise<Response> => {
  const refused = refusedApiBody(request);
  if (refused !== undefined) return refused;
  const origin = env.PUBLIC_ORIGIN;
  const verifier = createBetterAuthTokenVerifier((await mcpAuth(env)).auth);

  // The files that answers link to are no operations of the contract, so the door has none for them.
  const url = new URL(request.url);
  url.pathname = url.pathname.slice(API_PATH.length);
  const bearer = bearerOf(request);
  if (
    bearer !== undefined &&
    request.method === "GET" &&
    (isContentPath(url.pathname) || isExportPath(url.pathname))
  ) {
    const verification = await verifier.verify(bearer, apiResource(origin));
    if (verification.ok) {
      const { userId, scopes } = verification.principal;
      if (!scopes.includes(MCP_READ_SCOPE)) return lacksRead();
      return limited(env, userId, () =>
        serveContent(new Request(url, request), env, {
          tenantId: userId,
          accountConfigId: deriveAccountConfigId(userId),
        }),
      );
    }
  }

  // It refuses a token the same way for a link as for an operation.
  return createApiDoor({
    origin,
    verifier,
    serveApi: (call, { userId }) => limited(env, userId, () => serveApi(call, env, userId)),
  })(request);
};
