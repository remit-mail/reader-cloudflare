import { type ProcessContext, processEvent } from "@remit/imap-worker/process";
import { LOST_AFTER_MILLIS } from "@remit/mailbox-service";
import { EarlierChangesWaitError } from "../error-kind";
import { UnservedEventError } from "../mail/reported-job";
import type { JobFamily, ReaderEvent } from "../queue/routing";

const consumeSync = (
  event: ReaderEvent,
  context: ProcessContext,
  attempts: number,
): Promise<void> => {
  switch (event.type) {
    case "SYNC_MAILBOXES":
    case "SYNC_MESSAGES":
      return processEvent(event, context, attempts);
    default:
      throw new UnservedEventError("sync", event.type);
  }
};

const consumeBody = (
  event: ReaderEvent,
  context: ProcessContext,
  attempts: number,
): Promise<void> => {
  switch (event.type) {
    case "SYNC_MESSAGE_BODY":
      return processEvent(event, context, attempts);
    default:
      throw new UnservedEventError("body", event.type);
  }
};

/** Whether the mail server still has to follow a move, an erase or a mark in this account. */
const hasWaitingChange = async (
  { flagPush, mailbox, message }: ProcessContext["client"],
  accountId: string,
): Promise<boolean> => {
  if ((await flagPush.listByAccountId(accountId)).length > 0) return true;
  const folders = await mailbox.listAllByAccount(accountId);
  const waiting = await message.listWaiting(
    folders.map(({ mailboxId }) => mailboxId),
    Number.MAX_SAFE_INTEGER,
  );
  return waiting.length > 0;
};

const consumeMutation = async (
  event: ReaderEvent,
  context: ProcessContext,
  attempts: number,
): Promise<void> => {
  switch (event.type) {
    case "FLAG_PUSH":
    case "MOVE_MAIL":
    case "ERASE_MAIL":
    case "MAILBOX_CREATE":
    case "MAILBOX_RENAME":
    case "MAILBOX_DELETE":
    case "APPEND_SENT_MESSAGE":
    case "DELETE_ACCOUNT_OBJECTS":
      return processEvent(event, context, attempts);
    // Reader counts on a queue that keeps its order. This one keeps none, so the rows say
    // whether the changes of the page before are done.
    case "ORGANIZE_NEXT":
      if (await hasWaitingChange(context.client, event.accountId)) {
        // Then one of them has no job any more, and the dead letter ends the bulk change.
        if (event.timestamp < Date.now() - LOST_AFTER_MILLIS) {
          throw new Error("changes of this account waited for more than an hour");
        }
        throw new EarlierChangesWaitError();
      }
      return processEvent(event, context, attempts);
    default:
      throw new UnservedEventError("mutation", event.type);
  }
};

export const runMailJob = async (
  family: JobFamily,
  event: ReaderEvent,
  context: ProcessContext,
  attempts: number,
): Promise<void> => {
  switch (family) {
    case "sync":
      return consumeSync(event, context, attempts);
    case "body":
      return consumeBody(event, context, attempts);
    case "mutation":
      return consumeMutation(event, context, attempts);
  }
};
