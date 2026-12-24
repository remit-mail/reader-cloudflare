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
  const { envelope } = parsed;
  const fields = { family, type: envelope.event.type, attempt: message.attempts };
  await withLogContext(
    { correlationId: envelope.correlationId, tenantId: envelope.tenantId },
    () => {
      const started = Date.now();
      return deliver(envelope, message.attempts).then(
        (report) => {
          logQueueConsume({ ...fields, durationMs: Date.now() - started, ...report });
          if (report.outcome === "Acked") {
            message.ack();
            return;
          }
          message.retry(retryOptionsOf(family, message.attempts, report.errorKind));
        },
        (error: unknown) => {
          const errorKind = errorKindOf(error);
          message.retry(retryOptionsOf(family, message.attempts, errorKind));
          logQueueConsume({
            ...fields,
            durationMs: Date.now() - started,
            outcome: "Unreachable",
            errorKind,
            error: messageOf(error),
          });
        },
      );
    },
  );
};

export const consumeBatch = async (
  { messages }: MessageBatch<unknown>,
  family: QueueFamily,
  deliver: Deliver,
): Promise<void> => {
  for (const message of messages) await consumeMessage(message, family, deliver);
};
