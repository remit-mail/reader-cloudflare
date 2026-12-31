import type { MailEnv } from "../env";
import { errorKindOf, messageOf } from "../error-kind";
import { type ConsumeReport, log, logQueueConsume, noMailCalls, withLogContext } from "../log";
import { bindingFor } from "./producer";
import {
  EARLIER_CHANGE_DELAY_SECONDS,
  type LoggedFamily,
  OTHER_RELEASE_DELAY_SECONDS,
  parseEnvelope,
  type QueuedEvent,
  type QueueEnvelope,
  type QueueFamily,
  type ReaderEvent,
  retryOptionsOf,
} from "./routing";

export type Deliver<Event extends ReaderEvent = QueuedEvent> = (
  envelope: QueueEnvelope<Event>,
  attempt: number,
) => Promise<ConsumeReport>;

class UnknownQueueError extends Error {
  readonly queue: string;

  constructor(queue: string) {
    super(`queue ${queue} has no consumer in this Worker`);
    this.name = "UnknownQueueError";
    this.queue = queue;
  }
}

export const refuseQueue = ({ queue, messages }: MessageBatch<unknown>): never => {
  log.error("queue refused", { queue, size: messages.length });
  throw new UnknownQueueError(queue);
};

/** Runs one try of a job and logs how it went and what it took. */
export const deliverOnce = <Event extends ReaderEvent>(
  family: LoggedFamily,
  envelope: QueueEnvelope<Event>,
  attempt: number,
  deliver: Deliver<Event>,
) =>
  withLogContext(
    { correlationId: envelope.correlationId, tenantId: envelope.tenantId },
    async () => {
      const started = Date.now();
      const report = await deliver(envelope, attempt).catch((error: unknown) => ({
        outcome: "Unreachable" as const,
        errorKind: errorKindOf(error),
        error: messageOf(error),
      }));
      logQueueConsume({
        family,
        type: envelope.event.type,
        attempt,
        durationMs: Date.now() - started,
        ...report,
      });
      return report;
    },
  );

const consumeMessage = async (
  message: Message<unknown>,
  env: MailEnv,
  family: QueueFamily,
  deliver: Deliver,
): Promise<void> => {
  const parsed = parseEnvelope(message.body);
  if (!parsed.ok) {
    message.retry();
    logQueueConsume({
      family,
      type: "Unreadable",
      attempt: message.attempts,
      durationMs: 0,
      outcome: "Retried",
      poolWaitMs: 0,
      d1Queries: 0,
      ...noMailCalls(),
      errorKind: "validation",
      error: parsed.reason,
    });
    return;
  }
  const report = await deliverOnce(family, parsed.envelope, message.attempts, deliver);
  if (report.outcome === "Acked") return message.ack();
  if (report.errorKind === "earlierChange") {
    // It has not failed, so it uses up no try.
    await bindingFor(env, family).send(parsed.envelope, {
      delaySeconds: EARLIER_CHANGE_DELAY_SECONDS,
    });
    return message.ack();
  }
  if (report.errorKind !== "otherRelease") {
    // A failed round of the folders or of one folder is over, and the next one does its work. A job
    // that was cut off has not failed. Nor has one that broke at its first question to the mail
    // rows: it did not begin, and until it does its folder counts as queued and gets no other job.
    if (family === "sync" && report.outcome === "Retried" && report.mailCalls > 1) {
      return message.ack();
    }
    return message.retry(retryOptionsOf(family, message.attempts));
  }
  const delaySeconds = OTHER_RELEASE_DELAY_SECONDS;
  // It was cut off before, or refused after its first question to the mail rows. So it may have
  // done something, and its next delivery only ends the change.
  const hasBegun = message.attempts > 1 || (report.outcome === "Retried" && report.mailCalls > 1);
  if (hasBegun && family !== "sync") return message.retry({ delaySeconds });
  // This job did nothing yet, or it only reads mail and can do that again. So it goes out as a new
  // message, whose delivery is a first one.
  await bindingFor(env, family).send(parsed.envelope, { delaySeconds });
  message.ack();
};

export const consumeBatch = async (
  { messages }: MessageBatch<unknown>,
  env: MailEnv,
  family: QueueFamily,
  deliver: Deliver,
): Promise<void> => {
  for (const message of messages) await consumeMessage(message, env, family, deliver);
};
