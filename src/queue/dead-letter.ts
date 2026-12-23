import { openAppDb } from "../db/client";
import { deadLetters } from "../db/schema";
import type { Env } from "../env";
import { log } from "../log";
import { tenantMail } from "../stubs";
import type { QueueEnvelope } from "./routing";

const ID_FIELD = /Ids?$/;

const idsOf = (envelope: QueueEnvelope): Record<string, unknown> => ({
  correlationId: envelope.correlationId,
  ...Object.fromEntries(Object.entries(envelope.event).filter(([key]) => ID_FIELD.test(key))),
});

export const parkDeadLetter = async (
  binding: D1Database,
  deadLetterId: string,
  attempts: number,
  envelope: QueueEnvelope,
): Promise<void> => {
  await openAppDb(binding)
    .insert(deadLetters)
    .values({
      deadLetterId,
      tenantId: envelope.tenantId,
      type: envelope.event.type,
      attempts,
      body: JSON.stringify(idsOf(envelope)),
    })
    .onConflictDoNothing();
};

// The last delivery of a folder create can die before it writes its outcome, and
// nothing after the dead letter would settle the folder.
export const settleDeadLetter = async (
  env: Env,
  { tenantId, correlationId, event }: QueueEnvelope,
): Promise<void> => {
  if (event.type !== "MAILBOX_CREATE") return;
  const { accountId, mailboxId } = event;
  const failed = await tenantMail(env, tenantId).failFolderCreate(accountId, mailboxId);
  log.info("dead-lettered folder create settled", {
    event: "queue.dlq.settled",
    tenantId,
    correlationId,
    mailboxId,
    outcome: failed ? "Failed" : "LeftAlone",
  });
};
