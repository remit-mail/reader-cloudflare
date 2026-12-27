import type { ProcessContext } from "@remit/imap-worker/process";
import type { MailboxManagementEvent } from "@remit/mailbox-service";

/**
 * Lets a folder change that the release before reader#2188 queued run like one of today. That
 * release put the paths in the job. Its create holds the time of sending instead of the time of the
 * folder, so reader would skip it as out of date and show the folder as failed an hour later. It
 * also recorded a rename on every folder inside, and those would stand still for that hour and then
 * show as failed, although the rename went well. The mutation queue keeps a job for four days.
 */
export const likeToday = async (
  event: MailboxManagementEvent,
  { mailbox }: Pick<ProcessContext["client"], "mailbox">,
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
  return event;
};
