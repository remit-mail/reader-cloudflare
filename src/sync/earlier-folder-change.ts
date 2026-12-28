import type { ProcessContext } from "@remit/imap-worker/process";
import type { MailboxManagementEvent } from "@remit/mailbox-service";

/**
 * Lets a folder change that the release before reader#2188 queued run like one of today. That
 * release put the paths in the job. Its create holds the time of sending instead of the time of the
 * folder, so reader would skip it as out of date and show the folder as failed two days later. It
 * also recorded a rename on every folder inside, and those would stand still for those two days and
 * then show as failed, although the rename went well. A delete takes no mail along while mail is
 * still on its way out of the folder: that release left this check to the job, and today the
 * request does it.
 * The mutation queue keeps a job for four days.
 */
export const likeToday = async (
  event: MailboxManagementEvent,
  { mailbox, message }: Pick<ProcessContext["client"], "mailbox" | "message">,
): Promise<MailboxManagementEvent> => {
  const { type, accountId, mailboxId, timestamp } = event;
  if (type === "MAILBOX_CREATE" && "path" in event) {
    const [folder] = await mailbox.get(accountId, [mailboxId]);
    return folder ? { ...event, timestamp: folder.updatedAt } : event;
  }
  if (type === "MAILBOX_RENAME" && "oldPath" in event) {
    const waiting = await mailbox.findBySyncStatus(accountId, "pending");
    for (const inside of waiting) {
      if (inside.mailboxId === mailboxId || inside.updatedAt !== timestamp) continue;
      await mailbox.transition(accountId, inside.mailboxId, { from: ["pending"], to: "synced" });
    }
  }
  if (
    type === "MAILBOX_DELETE" &&
    "path" in event &&
    (await message.hasPlacementOnTheWay(mailboxId))
  ) {
    const { lastUid: _, ...takingNoMail } = event;
    return takingNoMail;
  }
  return event;
};
