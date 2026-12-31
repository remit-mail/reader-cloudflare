import { createRemitClient } from "@remit/backend/create-remit-client";
import { spamPipelineFromEnv } from "@remit/data-ports";
import { mailContract } from "../commit";
import type { JobsEnv } from "../env";
import type { ConsumeReport } from "../log";
import { purgeContext } from "../mail/account-purge";
import { runFanoutJob } from "../mail/fanout-jobs";
import { connectImap, loadWorkersTransport } from "../mail/imap-connect";
import { meteredPool } from "../mail/pool";
import { processContext, sendContext } from "../mail/process-context";
import { clientDeps, clientQueues } from "../mail/remit-client";
import { reportedJob } from "../mail/reported-job";
import { askObject, mailCaller, newMailJob, runOverMail } from "../mail-port/mail-call";
import { openRepositories } from "../mail-port/repositories";
import { settleDeadFiling, settleDeadSend } from "../mail-port/settle-dead-letter";
import { type DeadLetter, settleDeadLetter } from "../queue/dead-letter";
import type { CalendarJobEvent, QueueEnvelope, QueueFamily } from "../queue/routing";
import { tenantMail } from "../stubs";
import { runCalendarJob, runConnectedCalendarJob, settleGivenUpJob } from "./calendar-jobs";
import { refusingMailServer } from "./refusing-mail-server";
import { runSend } from "./send";

// The queues this Worker can take. It always takes the calendar queue, and the stage's list in
// npm-scripts/stages.mjs says which of the others it does.
export type JobsFamily = "smtp" | "fanout" | "calendar";

export const isJobsFamily = (family: QueueFamily): family is JobsFamily =>
  family === "smtp" || family === "fanout" || family === "calendar";

/** A job that a consumer of a queue or the Workflow of a calendar job hands to this Worker. */
export type HandedJob =
  | {
      readonly kind: "Queued";
      readonly family: JobsFamily;
      readonly envelope: QueueEnvelope;
      readonly attempt: number;
    }
  | {
      /** `GivenUp` settles what the last try left. */
      readonly kind: "InWorkflow" | "GivenUp";
      readonly family: "calendar";
      readonly envelope: QueueEnvelope<CalendarJobEvent>;
      readonly attempt: number;
    }
  | ({ readonly kind: "DeadLetter" } & DeadLetter);

/** What one run works with: reader's client, with the mail rows of one person behind the mail port. */
export const openRun = async (env: JobsEnv, tenantId: string) => {
  const connection = { tenantId, contract: mailContract };
  const stub = () => tenantMail(env, tenantId);
  const { call, restored } = mailCaller({ ...connection, stub });
  const { repositories, storage, stores } = openRepositories(env, call, restored);
  const transport = await loadWorkersTransport();
  const pool = meteredPool({ size: 1, overflow: "Wait" }, connectImap(transport));
  const client = createRemitClient({
    ...clientDeps(env, tenantId, repositories, storage, transport, pool, spamPipelineFromEnv(env)),
    queues: clientQueues(env, tenantId, () => restored()?.attempt),
  });
  const caller = () => ({ ...connection, restore: restored()?.attempt ?? null });
  return { call, restored, caller, stub, repositories, stores, pool, client };
};

/** Runs one job over the mail port. All it holds ends with the job. */
export const runJob = (env: JobsEnv, handed: HandedJob): Promise<ConsumeReport> => {
  if (handed.kind === "DeadLetter") {
    const { tenantId, restore } = handed.envelope;
    return settleDeadLetter(env, handed, {
      send: (event, job) => settleDeadSend(env, tenantId, event, restore, job),
      filing: (event, job) => settleDeadFiling(env, tenantId, event, job),
    });
  }
  const job = newMailJob();
  const { family, envelope, attempt } = handed;
  const { tenantId } = envelope;
  return reportedJob(family, envelope, attempt, job, async () => {
    const { call, restored, caller, stub, repositories, stores, pool, client } = await openRun(
      env,
      tenantId,
    );
    // The calendars are in D1, so these ask the mail object for nothing.
    if (handed.kind === "Queued" && handed.family === "calendar") {
      return runCalendarJob(handed.envelope.event, client);
    }
    if (handed.kind !== "Queued") {
      const { event } = handed.envelope;
      const context = processContext(env, tenantId, client, pool);
      if (handed.kind === "GivenUp") return settleGivenUpJob(event, context);
      const run = () => runConnectedCalendarJob(event, context, attempt);
      // Only a change can touch the mail rows: an answer to an invitation is on its card too.
      return event.type === "PUSH_CALENDAR_CHANGE" ? runOverMail(job, call, run) : run();
    }
    if (handed.family === "smtp") {
      const context = {
        ...sendContext(env, tenantId, repositories, client),
        ...(env.REFUSING_MAIL_SERVER !== undefined && { getSocket: refusingMailServer }),
      };
      // The first call has answered by then, so the last restore is known.
      return runOverMail(job, call, () =>
        runSend(handed.envelope, attempt, context, restored()?.attempt),
      );
    }
    const purge = purgeContext(env, tenantId, client, stores, async () => {
      await askObject(job, () => stub().wipe(caller()));
    });
    await runOverMail(job, call, () =>
      runFanoutJob(handed.envelope, purge, stores.mail, env.FANOUT_QUEUE),
    );
  });
};
