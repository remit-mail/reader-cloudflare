import type { AppendSentMessageEvent } from "@remit/smtp-worker/process";
import { openAppDb } from "../db/client";
import { deadLetters } from "../db/schema";
import type { MailEnv } from "../env";
import { type ConsumeReport, logQueueDeadLetter } from "../log";
import { reportedJob } from "../mail/reported-job";
import { callFor, type MailJob, newMailJob } from "../mail-port/mail-call";
import { endBulkChange } from "../mail-port/settle-dead-letter";
import { tenantMail } from "../stubs";
import { deliverOnce } from "./consume";
import { DEAD_LETTER_SUFFIX, FAMILY_OF, parseEnvelope, type QueueEnvelope } from "./routing";

/** A job that its queue gave up on. */
export interface DeadLetter {
  readonly id: string;
  readonly envelope: QueueEnvelope;
  readonly attempt: number;
}

export type SettleFiling = (event: AppendSentMessageEvent, job: MailJob) => Promise<void>;

const ID_FIELD = /Ids?$/;

const idsOf = (envelope: QueueEnvelope): Record<string, unknown> => ({
  correlationId: envelope.correlationId,
  ...Object.fromEntries(Object.entries(envelope.event).filter(([key]) => ID_FIELD.test(key))),
});

const park = async (binding: D1Database, { id, envelope, attempt }: DeadLetter): Promise<void> => {
  await openAppDb(binding)
    .insert(deadLetters)
    .values({
      deadLetterId: id,
      tenantId: envelope.tenantId,
      type: envelope.event.type,
      attempts: attempt,
      body: JSON.stringify(idsOf(envelope)),
    })
    .onConflictDoNothing();
};

// The last delivery of a send, a copy for Sent or a bulk change can die before it writes its
// outcome, and nothing after the dead letter would settle it.
const settle = async (
  env: MailEnv,
  { tenantId, correlationId, restore, event }: QueueEnvelope,
  settleFiling: SettleFiling,
  job: MailJob,
): Promise<void> => {
  switch (event.type) {
    // Only the mail object knows whether that send still runs there, and then this waits for it.
    case "SEND_MESSAGE":
      return callFor([job], () =>
        tenantMail(env, tenantId).settleDeadSend(tenantId, event, correlationId, restore),
      );
    case "APPEND_SENT_MESSAGE":
      return settleFiling(event, job);
    case "OrganizeJob":
      return endBulkChange(env, tenantId, event.organizeJobId, job);
    case "ORGANIZE_NEXT":
      return endBulkChange(env, tenantId, event.job.organizeJobId, job);
  }
};

/** Settles what the job left and keeps its ids. It never sends, and it can run twice. */
export const settleDeadLetter = (
  env: MailEnv,
  letter: DeadLetter,
  settleFiling: SettleFiling,
): Promise<ConsumeReport> => {
  const job = newMailJob();
  const { envelope, attempt } = letter;
  return reportedJob(DEAD_LETTER_SUFFIX, envelope, attempt, job, async () => {
    // One store being down must not keep the other from its write.
    const results = await Promise.allSettled([
      settle(env, envelope, settleFiling, job),
      park(env.DB, letter),
    ]);
    const failure = results.find((result) => result.status === "rejected");
    if (failure !== undefined) throw failure.reason;
  });
};

const consumeOne = async (
  message: Message<unknown>,
  run: (letter: DeadLetter) => Promise<ConsumeReport>,
): Promise<void> => {
  const { id, attempts: attempt } = message;
  const parsed = parseEnvelope(message.body);
  if (!parsed.ok) {
    logQueueDeadLetter({ id, attempt, type: "Unreadable", reason: parsed.reason });
    return message.ack();
  }
  const { envelope } = parsed;
  const { tenantId, correlationId, event } = envelope;
  const { type } = event;
  logQueueDeadLetter({ id, attempt, family: FAMILY_OF[type], type, tenantId, correlationId });
  const { outcome } = await deliverOnce(DEAD_LETTER_SUFFIX, envelope, attempt, () =>
    run({ id, envelope, attempt }),
  );
  if (outcome === "Acked") return message.ack();
  // Nothing is behind this queue, so its four tries span about 19 minutes. That is also longer
  // than a mail object can refuse this Worker after a release.
  message.retry({ delaySeconds: 10 ** attempt });
};

export const consumeDeadLetters = async (
  { messages }: MessageBatch<unknown>,
  run: (letter: DeadLetter) => Promise<ConsumeReport>,
): Promise<void> => {
  for (const message of messages) await consumeOne(message, run);
};
