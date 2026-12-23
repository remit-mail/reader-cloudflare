import { z } from "zod";
import { requireServiceTenant } from "./access";
import { MAIL_RESTORE_PATH } from "./api/paths";
import type { Env } from "./env";
import { apiError, notFound, unauthorized } from "./http";
import { log } from "./log";
import { restoreMail } from "./mail-restore";
import { countRemovedMailboxes } from "./removed-mailboxes/count";

const restoreBody = z.object({ moment: z.string().max(100) });

/**
 * What an operator does on /admin, for the agent service token on dev: that token
 * is no person there. It restores its own mail database only.
 */
export const serveDevMaintenance = async (
  request: Request,
  env: Env,
  path: string,
): Promise<Response> => {
  if (env.DEV_MAINTENANCE === undefined || request.method !== "POST") return notFound("Page");
  const result = await requireServiceTenant(request, env);
  if (!result.ok) {
    log.warn("access denied", { path, reason: result.reason });
    return unauthorized(result.reason);
  }
  const { tenantId } = result.tenant;
  if (tenantId !== env.AGENT_TENANT) {
    return apiError(403, "Forbidden", "Only the agent service token runs maintenance on dev");
  }
  if (path !== MAIL_RESTORE_PATH) return Response.json(await countRemovedMailboxes(env));
  const body = restoreBody.safeParse(await request.json().catch(() => undefined));
  if (!body.success) return apiError(400, "InvalidRequest", "Send the moment to go back to");
  const restored = await restoreMail(env, tenantId, body.data.moment);
  return restored.ok ? Response.json(restored) : apiError(400, "InvalidRequest", restored.message);
};
