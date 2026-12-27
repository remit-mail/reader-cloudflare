import { buildSyncMailboxesMessage } from "@remit/backend/trigger-sync";
import { recordGivenUpChange } from "@remit/imap-worker/mailbox-management";
import { type LogBindings, type Logger, logger, normalizeLogArguments } from "@remit/logger";
import { mailContract } from "../commit";
import { openAppDb } from "../db/client";
import { deadLetters } from "../db/schema";
import type { MailEnv } from "../env";
import { mailCaller, newMailJob, runOverMail } from "../mail-port/mail-call";
import { openRepositories } from "../mail-port/repositories";
import { tenantMail } from "../stubs";
import { envelopeOf, type QueuedEvent, type QueueEnvelope } from "./routing";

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

const loggerWithoutPaths: Logger = {
  ...logger,
  info: (first: LogBindings | string, second?: LogBindings | string) => {
    const [{ oldPath, newPath, ...fields }, message] = normalizeLogArguments(first, second);
    logger.info(fields, message);
  },
};

/**
 * Settles the folder of a rename or a delete the queue gave up on as failed, unless a later change
 * waits for it. A change that did happen on the mail server is then found by the folder sync, so
 * that one follows at once.
 */
export const settleDeadFolderChange = async (
  env: MailEnv,
  envelope: QueueEnvelope,
  event: Extract<QueuedEvent, { type: "MAILBOX_RENAME" | "MAILBOX_DELETE" }>,
): Promise<void> => {
  const { tenantId } = envelope;
  const { call, restored } = mailCaller({
    stub: () => tenantMail(env, tenantId),
    tenantId,
    contract: mailContract,
  });
  const { repositories } = openRepositories(env, call, restored);
  await runOverMail(newMailJob(), call, () =>
    recordGivenUpChange(repositories, event, loggerWithoutPaths),
  );
  const { body } = buildSyncMailboxesMessage({ accountId: event.accountId });
  await env.SYNC.send(envelopeOf(envelope, body));
};
