import { type ProcessContext, processEvent } from "@remit/imap-worker/process";
import type { SendMessageEvent } from "@remit/smtp-worker/process";
import { d1Queries, withD1Meter } from "../db/client";
import { errorKindOf, messageOf } from "../error-kind";
import { type ConsumeReport, type MailCost, withLogContext } from "../log";
import type { JobFamily, QueueEnvelope, QueueFamily, ReaderEvent } from "../queue/routing";
import { metered } from "./pool";

export class UnservedEventError extends Error {
  readonly family: QueueFamily;
  readonly type: ReaderEvent["type"];

  constructor(family: QueueFamily, type: ReaderEvent["type"]) {
    super(`the ${family} queue has no consumer for ${type} in this Worker yet`);
    this.name = "UnservedEventError";
    this.family = family;
    this.type = type;
  }
}

export type SendMail = (event: SendMessageEvent, attempts: number) => Promise<void>;

export interface MailJobContexts {
  readonly process: ProcessContext;
  readonly send: SendMail;
}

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

const consumeMutation = (
  event: ReaderEvent,
  context: ProcessContext,
  attempts: number,
): Promise<void> => {
  switch (event.type) {
    case "FLAG_PUSH":
    case "PLACEMENT_MOVE_PUSH":
    case "MAILBOX_CREATE":
    case "MAILBOX_RENAME":
    case "MAILBOX_DELETE":
    case "MESSAGE_MOVE":
    case "MESSAGE_DELETE":
    case "MESSAGE_COPY":
    case "EMPTY_TRASH":
    case "APPEND_SENT_MESSAGE":
    case "DELETE_ACCOUNT_OBJECTS":
      return processEvent(event, context, attempts);
    default:
      throw new UnservedEventError("mutation", event.type);
  }
};

const consumeSmtp = (event: ReaderEvent, send: SendMail, attempts: number): Promise<void> => {
  switch (event.type) {
    case "SEND_MESSAGE":
      return send(event, attempts);
    default:
      throw new UnservedEventError("smtp", event.type);
  }
};

export const runMailJob = async (
  family: JobFamily,
  event: ReaderEvent,
  { process, send }: MailJobContexts,
  attempts: number,
): Promise<void> => {
  switch (family) {
    case "sync":
      return consumeSync(event, process, attempts);
    case "body":
      return consumeBody(event, process, attempts);
    case "mutation":
      return consumeMutation(event, process, attempts);
    case "smtp":
      return consumeSmtp(event, send, attempts);
  }
};

const accountOf = (event: ReaderEvent): Record<string, string> =>
  "accountId" in event && typeof event.accountId === "string" ? { accountId: event.accountId } : {};

// `mail` is read once the job has settled, so the job can count its calls into it.
export const reportedJob = (
  family: QueueFamily,
  { tenantId, correlationId, event }: QueueEnvelope,
  attempt: number,
  mail: Readonly<MailCost>,
  run: () => Promise<void>,
): Promise<ConsumeReport> => {
  const pool = { waitedMs: 0 };
  const cost = () => ({
    poolWaitMs: pool.waitedMs,
    d1Queries: d1Queries(),
    mailCalls: mail.mailCalls,
    slowestMailCallMs: mail.slowestMailCallMs,
  });
  const fields = { correlationId, tenantId, family, attempt, ...accountOf(event) };
  return withLogContext(fields, () =>
    withD1Meter(() =>
      metered(pool, run).then(
        (): ConsumeReport => ({ outcome: "Acked", ...cost() }),
        (error: unknown): ConsumeReport => ({
          outcome: "Retried",
          ...cost(),
          errorKind: errorKindOf(error),
          error: messageOf(error),
        }),
      ),
    ),
  );
};
