import { requireServiceTenant } from "./access";
import { REMOVED_MAILBOX_COUNT_PATH } from "./api/paths";
import type { Env } from "./env";
import { messageOf } from "./error-kind";
import { apiError, notFound, unauthorized } from "./http";
import { log } from "./log";
import { countRemovedMailboxes } from "./removed-mailboxes/count";

/** The operator's count on /admin, for the agent service token on dev: that token is no person there. */
export const serveDevMaintenance = async (request: Request, env: Env): Promise<Response> => {
  if (env.DEV_MAINTENANCE === undefined || request.method !== "POST") return notFound("Page");
  const result = await requireServiceTenant(request, env);
  if (!result.ok) {
    log.warn("access denied", { path: REMOVED_MAILBOX_COUNT_PATH, reason: result.reason });
    return unauthorized(result.reason);
  }
  if (result.tenant.tenantId !== env.AGENT_TENANT) {
    return apiError(403, "Forbidden", "Only the agent service token runs maintenance on dev");
  }
  let stoppedBy: string | undefined;
  const count = await countRemovedMailboxes(env, (error) => {
    stoppedBy = messageOf(error);
  });
  return Response.json({ ...count, stoppedBy });
};
