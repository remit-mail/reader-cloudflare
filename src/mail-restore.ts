import type { Env } from "./env";
import { errorKindOf, messageOf } from "./error-kind";
import { log, withLogContext } from "./log";
import type { RestorePoint } from "./mail/restore";
import type { MailRestore } from "./operator-settings-contract";
import { tenantMail } from "./stubs";

const HISTORY_MS = 30 * 24 * 60 * 60_000;
const UTC_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?Z$/;
const BOOKMARK = /^[0-9a-f]{8}-[0-9a-f]{8}-[0-9a-f]{8}-[0-9a-f]{32}$/;

const refused = (message: string): MailRestore => ({ ok: false, armed: false, message });

const unfinished = (what: string, undoBookmark: string): MailRestore => ({
  ok: false,
  armed: true,
  message: [
    what,
    `Keep this bookmark, also when you start it again. As the moment, it brings back the mail as it was before, within 30 days: ${undoBookmark}`,
    "This page shows it once.",
  ].join("\n"),
});

const pointOf = (moment: string): RestorePoint | undefined => {
  if (BOOKMARK.test(moment)) return { kind: "Bookmark", bookmark: moment };
  const at = UTC_TIME.test(moment) ? Date.parse(moment) : Number.NaN;
  return Number.isNaN(at) ? undefined : { kind: "Time", at };
};

/** Puts one person's mail database back, and says whether it worked and how to undo it. */
export const restoreMail = async (
  env: Env,
  tenantId: string,
  moment: string,
): Promise<MailRestore> => {
  const startedAt = Date.now();
  const point = pointOf(moment.trim());
  if (point === undefined) {
    return refused("Give a UTC time like 2026-01-31T14:02:00Z, or an undo bookmark.");
  }
  if (point.kind === "Time" && (point.at > startedAt || point.at < startedAt - HISTORY_MS)) {
    return refused("Give a time in the last 30 days.");
  }
  return withLogContext({ correlationId: crypto.randomUUID(), tenantId }, async () => {
    const { attempt, bookmark, undoBookmark } = await tenantMail(env, tenantId).armRestore(
      tenantId,
      point,
    );
    // The page may never get its answer, so the way back is in the log first.
    log.info("mail restore armed", { event: "mail.restore", moment, bookmark, undoBookmark });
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
    const { stoppedMails, migrationsRunAgain } = check;
    return { ok: true, bookmark, undoBookmark, stoppedMails, migrationsRunAgain };
  });
};
