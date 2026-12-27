import { type ProcessContext, processEvent } from "@remit/imap-worker/process";
import { UnservedEventError } from "../mail/reported-job";
import { attemptsOn, type JobFamily, type ReaderEvent } from "../queue/routing";
import { likeToday } from "./earlier-folder-change";

const consumeSync = (
  event: ReaderEvent,
  context: ProcessContext,
  attempts: number,
): Promise<void> => {
  switch (event.type) {
    case "SYNC_MAILBOXES":
    case "SYNC_MESSAGES":
      return processEvent(event, context, attempts, async () => attemptsOn("sync"));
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
      return processEvent(event, context, attempts, async () => attemptsOn("body"));
    default:
      throw new UnservedEventError("body", event.type);
  }
};

const consumeMutation = async (
  event: ReaderEvent,
  context: ProcessContext,
  attempts: number,
): Promise<void> => {
  switch (event.type) {
    case "FLAG_PUSH":
    case "PLACEMENT_MOVE_PUSH":
    case "MESSAGE_MOVE":
    case "MESSAGE_DELETE":
    case "EMPTY_TRASH":
    case "APPEND_SENT_MESSAGE":
    case "DELETE_ACCOUNT_OBJECTS":
      return processEvent(event, context, attempts, async () => attemptsOn("mutation"));
    case "MAILBOX_CREATE":
    case "MAILBOX_RENAME":
    case "MAILBOX_DELETE":
      return processEvent(await likeToday(event, context.client), context, attempts, async () =>
        attemptsOn("mutation"),
      );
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
