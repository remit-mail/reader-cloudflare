import type { capturedMails } from "login-db-schema";
import { requireServiceTenant } from "./access";
import { LOGIN_MAIL_PATH } from "./api/paths";
import type { Env } from "./env";
import { apiError, notFound, unauthorized } from "./http";
import { log } from "./log";

export interface LoginMailReader {
  latest(): Promise<(typeof capturedMails.$inferSelect)[]>;
}

export const serveLoginMail = async (request: Request, env: Env): Promise<Response> => {
  const reader = env.LOGIN_MAIL;
  if (reader === undefined || request.method !== "GET") {
    return notFound("Captured login mail");
  }
  const result = await requireServiceTenant(request, env);
  if (!result.ok) {
    log.warn("access denied", { path: LOGIN_MAIL_PATH, reason: result.reason });
    return unauthorized(result.reason);
  }
  if (result.tenant.tenantId !== env.AGENT_TENANT) {
    return apiError(403, "Forbidden", "Only the agent service token reads captured login mail");
  }
  const messages = await reader.latest();
  return Response.json({ messages }, { headers: { "cache-control": "no-store" } });
};
