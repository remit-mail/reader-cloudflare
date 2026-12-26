import type { Env } from "./env";
import { errorKindOf, messageOf } from "./error-kind";
import { log, withLogContext } from "./log";
import { HISTORY_MS } from "./mail/restore";
import type { MailPointsAnswer, MailRestore } from "./operator-settings-contract";
import { tenantMail } from "./stubs";

const UTC_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?Z$/;
const BOOKMARK = /^[0-9a-f]{8}-[0-9a-f]{8}-[0-9a-f]{8}-[0-9a-f]{32}$/;

const unfinished = (what: string, undoBookmark: string): MailRestore => ({
  ok: false,
  armed: true,
  message: [
    what,
    `Keep this bookmark, also when you start it again. It brings back the mail as it was before this restore, within 30 days: ${undoBookmark}`,
    "This page shows it once.",
  ].join("\n"),
});

/** The points one person's mail database can go back to around a time. It changes nothing. */
export const findMailPoints = async (
  env: Env,
  tenantId: string,
  time: string,
): Promise<MailPointsAnswer> => {
  const at = UTC_TIME.test(time.trim()) ? Date.parse(time.trim()) : Number.NaN;
  if (Number.isNaN(at)) {
    return { ok: false, message: "Give a time in UTC, like 2026-01-31T14:02:00Z." };
  }
  const now = Date.now();
  if (at > now || at < now - HISTORY_MS) {
    return { ok: false, message: "Give a time in the last 30 days." };
  }
  return { ok: true, ...(await tenantMail(env, tenantId).mailPoints(at)) };
};

/** Puts one person's mail database back, and says whether it worked and how to undo it. */
export const restoreMail = async (env: Env, tenantId: string, to: string): Promise<MailRestore> => {
  const startedAt = Date.now();
  const bookmark = to.trim();
  if (!BOOKMARK.test(bookmark)) {
    return {
      ok: false,
      armed: false,
      message: "Give a bookmark. For a time, first find the points around it.",
    };
  }
  return withLogContext({ correlationId: crypto.randomUUID(), tenantId }, async () => {
    const { attempt, undoBookmark } = await tenantMail(env, tenantId).armRestore(
      tenantId,
      bookmark,
    );
    // The page may never get its answer, so the way back is in the log first.
    log.info("mail restore armed", { event: "mail.restore", bookmark, undoBookmark });
    // The restart breaks its own call. Only the check can tell whether it worked.
    await tenantMail(env, tenantId)
      .restart()
      .catch(() => {});
    const check = await tenantMail(env, tenantId)
      .checkRestore(tenantId, attempt, startedAt)
      .catch((error: unknown) => {
        // The mail may be back, so the answer must not ask for a second restore.
        log.error("mail restore check failed", {
          event: "mail.restore",
          undoBookmark,
          errorKind: errorKindOf(error),
          error: messageOf(error),
        });
      });
    if (check === undefined) {
      return unfinished(
        "We could not check whether the mail was put back. It may be back already, or still go back by itself. Ask the person to look before you start it again, because a second restore also throws away what came in since the first.",
        undoBookmark,
      );
    }
    log.info("mail restore checked", { event: "mail.restore", undoBookmark, ...check });
    if (!check.putBack) {
      return unfinished(
        "The mail was not put back yet. It can still go back by itself, the next time this mail database starts. Start it again right away.",
        undoBookmark,
      );
    }
    const { stoppedMails, newestChange, migrationsRunAgain } = check;
    return { ok: true, bookmark, undoBookmark, stoppedMails, newestChange, migrationsRunAgain };
  });
};
