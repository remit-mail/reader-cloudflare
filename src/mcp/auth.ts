import {
  CLIENT_IP_HEADER,
  createMcpAuth,
  type McpAuthServer,
  type McpIdentity,
  mcpDatabase,
} from "@remit/mcp-server/app";
import { verifyAccessIdentity } from "../access";
import { CONNECTING_IP_HEADER } from "../api/serve";
import { openAppDb } from "../db/client";
import { mcpAccount, mcpUser } from "../db/schema";
import type { Env } from "../env";
import { log } from "../log";
import { enrolTenant, isTenantDisabled, isTenantOperator } from "../tenant-email";

export const withConnectingIp = (request: Request): Request => {
  const headers = new Headers(request.headers);
  const connectingIp = request.headers.get(CONNECTING_IP_HEADER);
  if (connectingIp === null) headers.delete(CLIENT_IP_HEADER);
  else headers.set(CLIENT_IP_HEADER, connectingIp);
  return new Request(request, { headers });
};

const accessIdentity = (env: Env, origin: string): McpIdentity => ({
  isDisabled: (userId) => isTenantDisabled(env.DB, env.LOGIN_OPERATOR, userId),
  isOperator: (userId) => isTenantOperator(env.DB, env.LOGIN_OPERATOR, userId),
  audit: async (record) => log.info("mcp identity audit", { event: "mcp.audit", ...record }),
  browser: {
    subjectOf: async (headers) => {
      const result = await verifyAccessIdentity(new Request(origin, { headers }), env);
      if (!result.ok) return undefined;
      // The disabled check that follows refuses anyone the directory does not hold.
      const tenant = await enrolTenant(env.DB, result.identity);
      return { id: tenant.tenantId };
    },
  },
});

export const mcpAuth = async (env: Env): Promise<McpAuthServer> => {
  const origin = env.PUBLIC_ORIGIN;
  return createMcpAuth(
    { origin, secret: await env.MCP_AUTH_SECRET.get(), signInEnabled: true },
    mcpDatabase(openAppDb(env.DB), { user: mcpUser, account: mcpAccount }),
    accessIdentity(env, origin),
  );
};
