import type { AppendSentMessageEvent } from "@remit/smtp-worker/process";
import { mailContract } from "../commit";
import type { MailEnv } from "../env";
import { showUnfiled } from "../mail/dead-filing";
import type { TenantRepositories } from "../mail/memory-mailbox-lock";
import { tenantMail } from "../stubs";
import { type MailJob, mailCaller, runOverMail } from "./mail-call";
import { openRepositories } from "./repositories";

const GOES_ON: readonly string[] = ["Pending", "Running", "Stopping"];

const overMail = (
  env: MailEnv,
  tenantId: string,
  job: MailJob,
  settle: (repositories: TenantRepositories) => Promise<void>,
): Promise<void> => {
  const stub = () => tenantMail(env, tenantId);
  const { call, restored } = mailCaller({ stub, tenantId, contract: mailContract });
  const { repositories } = openRepositories(env, call, restored);
  return runOverMail(job, call, () => settle(repositories));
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

export const settleDeadFiling = (
  env: MailEnv,
  tenantId: string,
  event: AppendSentMessageEvent,
  job: MailJob,
): Promise<void> =>
  overMail(env, tenantId, job, ({ outboxMessage }) => showUnfiled(outboxMessage, tenantId, event));
