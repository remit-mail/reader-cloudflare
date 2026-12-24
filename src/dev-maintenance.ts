import { z } from "zod";
import { requireServiceTenant } from "./access";
import {
  HANGING_FEED_ROOT,
  LARGE_MAIL_CHECK_PATH,
  MADE_UP_MAILS_PATH,
  MAIL_POINTS_PATH,
  MAIL_RESTORE_PATH,
  REMOVED_MAILBOX_COUNT_PATH,
} from "./api/paths";
import type { Env } from "./env";
import { apiError, notFound, unauthorized } from "./http";
import { log } from "./log";
import { addMadeUpMails } from "./made-up-mails";
import { findMailPoints, restoreMail } from "./mail-restore";
import { countRemovedMailboxes } from "./removed-mailboxes/count";
import { tenantMail } from "./stubs";

const PATHS: ReadonlySet<string> = new Set([
  MAIL_POINTS_PATH,
  MAIL_RESTORE_PATH,
  REMOVED_MAILBOX_COUNT_PATH,
  LARGE_MAIL_CHECK_PATH,
  MADE_UP_MAILS_PATH,
]);

// Longer than reader waits for a feed.
const HANGS_MS = 60_000;
const EMPTY_CALENDAR =
  "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//remit//dev//EN\r\nEND:VCALENDAR\r\n";

/** A feed for `smoke:dev` to subscribe to. It holds nothing, so anybody may read it. */
export const serveHangingFeed = async ({ pathname }: URL): Promise<Response> => {
  if (Date.now() >= Number.parseInt(pathname.slice(HANGING_FEED_ROOT.length), 10)) {
    await new Promise((resolve) => setTimeout(resolve, HANGS_MS));
  }
  return new Response(EMPTY_CALENDAR, { headers: { "content-type": "text/calendar" } });
};

export const isDevMaintenancePath = (path: string): boolean => PATHS.has(path);

const pointsBody = z.object({ time: z.string().max(100) });
const largeMailBody = z.object({ outboxMessageId: z.string().max(100) });
const madeUpBody = z.object({ accountId: z.string().max(100) });
const restoreBody = z.object({ bookmark: z.string().max(100) });

const MADE_UP_MAILS = 100;

const answer = (result: { readonly ok: boolean; readonly message?: string }): Response =>
  result.ok
    ? Response.json(result)
    : apiError(400, "InvalidRequest", result.message ?? "Refused without a reason");

/**
 * What an operator does on /admin, for the agent service token on dev: that token
 * is no person there. It works on its own mail database only.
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
  if (path === REMOVED_MAILBOX_COUNT_PATH) return Response.json(await countRemovedMailboxes(env));
  const sent = await request.json().catch(() => undefined);
  if (path === MAIL_POINTS_PATH) {
    const body = pointsBody.safeParse(sent);
    if (!body.success) return apiError(400, "InvalidRequest", "Send the time to look around");
    return answer(await findMailPoints(env, tenantId, body.data.time));
  }
  if (path === LARGE_MAIL_CHECK_PATH) {
    const body = largeMailBody.safeParse(sent);
    if (!body.success) return apiError(400, "InvalidRequest", "Send the id of the draft");
    return Response.json(
      await tenantMail(env, tenantId).checkLargeMail(tenantId, body.data.outboxMessageId),
    );
  }
  if (path === MADE_UP_MAILS_PATH) {
    const body = madeUpBody.safeParse(sent);
    if (!body.success) return apiError(400, "InvalidRequest", "Send the id of the mailbox");
    return Response.json(await addMadeUpMails(env, tenantId, body.data.accountId, MADE_UP_MAILS));
  }
  const body = restoreBody.safeParse(sent);
  if (!body.success) return apiError(400, "InvalidRequest", "Send the bookmark to go back to");
  return answer(await restoreMail(env, tenantId, body.data.bookmark));
};
