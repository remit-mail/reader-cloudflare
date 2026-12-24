import { createRemitClient, type RemitClientDeps } from "@remit/backend/create-remit-client";
import { spamPipelineFromEnv } from "@remit/data-ports";
import { mailContract } from "../commit";
import type { JobsEnv } from "../env";
import type { ConsumeReport } from "../log";
import { purgeContext } from "../mail/account-purge";
import { runFanoutJob } from "../mail/fanout-jobs";
import { connectImap, loadWorkersTransport } from "../mail/imap-connect";
import { reportedJob } from "../mail/mail-jobs";
import { meteredPool } from "../mail/pool";
import { clientDeps, clientQueues } from "../mail/remit-client";
import { changesWhatSearchFinds } from "../mail/search-fill";
import { askObject, mailCaller, newMailJob, runOverMail } from "../mail-port/mail-call";
import { openRepositories } from "../mail-port/repositories";
import { queueProducer } from "../queue/producer";
import type { CalendarRefresh, EventOn, QueueEnvelope } from "../queue/routing";
import { tenantMail } from "../stubs";

type FanoutEvent = Exclude<EventOn<"accountFanout">, CalendarRefresh>;

// The queues this Worker can take. The stage's list in npm-scripts/stages.mjs says which it does.
export type JobsFamily = "fanout";

export interface QueuedJob {
  readonly kind: "Queued";
  readonly family: JobsFamily;
  readonly envelope: QueueEnvelope;
  readonly attempt: number;
}

/** Runs one job over the mail port. All it holds ends with the job. */
export const runQueuedJob = (
  env: JobsEnv,
  { family, envelope, attempt }: QueuedJob,
): Promise<ConsumeReport> => {
  const job = newMailJob();
  const { tenantId } = envelope;
  return reportedJob(family, envelope, attempt, job, async () => {
    const connection = { tenantId, contract: mailContract };
    const stub = () => tenantMail(env, tenantId);
    const { call, restored } = mailCaller({ ...connection, stub });
    const caller = () => ({ ...connection, restore: restored()?.attempt ?? null });
    const { repositories, storage, stores } = openRepositories(env, call, restored);
    const transport = await loadWorkersTransport();
    const client = createRemitClient({
      ...clientDeps(
        env,
        tenantId,
        repositories,
        storage,
        transport,
        meteredPool({ size: 1, overflow: "Wait" }, connectImap(transport)),
        spamPipelineFromEnv(env),
      ),
      queues: {
        ...clientQueues(env, tenantId, () => restored()?.attempt),
        // No job here asks for a calendar refresh, which goes over no queue yet.
        accountFanout: queueProducer<"Standard", FanoutEvent>(
          "Standard",
          env,
          tenantId,
        ) as RemitClientDeps["queues"]["accountFanout"],
      },
    });
    const purge = purgeContext(env, tenantId, client, stores, async () => {
      await askObject(job, () => stub().wipe(caller()));
    });
    await runOverMail(job, call, async () => {
      // Until the index is full, the tenant object keeps such a job and queues it again later.
      if (changesWhatSearchFinds(envelope)) {
        const wait = await askObject(job, () => stub().keepUntilSearchable(envelope, caller()));
        if (wait === "Kept") return;
      }
      await runFanoutJob(envelope.event, purge);
    });
  });
};
