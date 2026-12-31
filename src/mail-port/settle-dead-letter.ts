import {
  type AppendSentMessageEvent,
  handleDeadSendMessage,
  type SendMessageEvent,
} from "@remit/smtp-worker/process";
import { mailContract } from "../commit";
import type { MailEnv } from "../env";
import { showUnfiled } from "../mail/dead-filing";
import type { TenantRepositories } from "../mail/memory-mailbox-lock";
import { smtpPorts } from "../mail/process-context";
import { isFromBeforeRestore } from "../mail/restore";
import { tenantMail } from "../stubs";
import { type MailJob, mailCaller, runOverMail } from "./mail-call";
import { openRepositories } from "./repositories";

const GOES_ON: readonly string[] = ["Pending", "Running", "Stopping"];

const overMail = (
  env: MailEnv,
  tenantId: string,
  job: MailJob,
  settle: (repositories: TenantRepositories, lastRestore: string | undefined) => Promise<void>,
): Promise<void> => {
  const stub = () => tenantMail(env, tenantId);
  const { call, restored } = mailCaller({ stub, tenantId, contract: mailContract });
  const { repositories } = openRepositories(env, call, restored);
  return runOverMail(job, call, () => settle(repositories, restored()?.attempt));
};

/** Ends a bulk change when the queue gave up on one of its jobs. What was done stays done. */
export const endBulkChange = (
  env: MailEnv,
  tenantId: string,
  organizeJobId: string,
  job: MailJob,
): Promise<void> =>
  overMail(env, tenantId, job, async ({ organizeJobRequest }) => {
    const { state } = await organizeJobRequest.get(organizeJobId);
    if (!GOES_ON.includes(state)) return;
    await organizeJobRequest.update(organizeJobId, {
      state: "Failed",
      nextPosition: "",
      errorMessage: "Remit stopped while this was running. What was done stays done.",
    });
  });

/**
 * Ends the mail of a send that was given up, wherever it ran. It waits for no send: one that still
 * runs holds the claim, and so corrects what this wrote.
 */
export const settleDeadSend = (
  env: MailEnv,
  tenantId: string,
  event: SendMessageEvent,
  stamped: string | undefined,
  job: MailJob,
): Promise<void> =>
  overMail(env, tenantId, job, async (repositories, lastRestore) => {
    if (isFromBeforeRestore(stamped, lastRestore)) return;
    await handleDeadSendMessage(event, { ports: smtpPorts(repositories), turns: new Map() });
  });

export const settleDeadFiling = (
  env: MailEnv,
  tenantId: string,
  event: AppendSentMessageEvent,
  job: MailJob,
): Promise<void> =>
  overMail(env, tenantId, job, ({ outboxMessage }) => showUnfiled(outboxMessage, tenantId, event));
