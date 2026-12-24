import { errorKindOf, messageOf } from "../error-kind";
import { type ConsumeReport, log, logQueueConsume, noMailCalls, withLogContext } from "../log";
import { parseEnvelope, type QueueEnvelope, type QueueFamily, retryOptionsOf } from "./routing";

export type Deliver = (envelope: QueueEnvelope, attempt: number) => Promise<ConsumeReport>;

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
export const deliverOnce = (
  family: QueueFamily,
  envelope: QueueEnvelope,
  attempt: number,
  deliver: Deliver,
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
  if (report.outcome === "Acked") message.ack();
  else message.retry(retryOptionsOf(family, message.attempts, report.errorKind));
};

export const consumeBatch = async (
  { messages }: MessageBatch<unknown>,
  family: QueueFamily,
  deliver: Deliver,
): Promise<void> => {
  for (const message of messages) await consumeMessage(message, family, deliver);
};
