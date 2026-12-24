import { CALENDAR_SECOND_DELIVERY_SECONDS } from "../api/host-limits";
import type { JobsEnv } from "../env";
import { type ConsumeReport, installRemitLogger } from "../log";
import { consumeBatch, refuseQueue } from "../queue/consume";
import { roleOfQueue } from "../queue/routing";
import { placeOf } from "./place";
import { isJobsFamily, type QueuedJob, runQueuedJob } from "./run";

installRemitLogger();

// Cloudflare places only the `fetch` of a Worker near the data. A queue consumer runs in the western
// US, so it hands each job to this Worker's own `fetch`. The Worker has no public address.
const handOver = async (env: JobsEnv, job: QueuedJob): Promise<ConsumeReport> => {
  const response = await env.SELF.fetch("https://jobs.internal/run", {
    method: "POST",
    body: JSON.stringify(job),
  });
  if (!response.ok) throw new Error(`the job run answered ${response.status}`);
  return response.json();
};

export default {
  async fetch(request: Request, env: JobsEnv, ctx: ExecutionContext): Promise<Response> {
    const place = placeOf();
    const job = await request.json<QueuedJob>();
    const run = runQueuedJob(env, job);
    // A consumer that ended early is gone after 30 s, as long as a feed may hang. This gives the run
    // up to 30 s more, so it can still store what it read.
    if (job.family === "calendar") ctx.waitUntil(run);
    return Response.json({ ...(await run), place: place.seen });
  },

  async queue(batch: MessageBatch<unknown>, env: JobsEnv, ctx: ExecutionContext): Promise<void> {
    const role = roleOfQueue(batch.queue);
    if (role.kind !== "consumed" || !isJobsFamily(role.family)) return refuseQueue(batch);
    const { family } = role;
    const consume = () =>
      consumeBatch(batch, family, (envelope, attempt) =>
        handOver(env, { kind: "Queued", family, envelope, attempt }),
      );
    // Cloudflare starts no second consumer while a batch is open, so everybody behind a feed that
    // hangs would wait for it. The first delivery of a calendar job therefore ends at once, and the
    // job goes on without it. The second delivery is asked for first, and Cloudflare ignores any
    // later answer: it does what a run that was cut off left, and finds nothing to do after others.
    // The refreshes of different people so run side by side, and that is meant: nobody waits for
    // another person's. `CALENDAR_READS_AT_ONCE` counts within one job.
    if (family === "calendar" && batch.messages.every(({ attempts }) => attempts === 1)) {
      for (const message of batch.messages)
        message.retry({ delaySeconds: CALENDAR_SECOND_DELIVERY_SECONDS });
      ctx.waitUntil(consume());
      return;
    }
    await consume();
  },
} satisfies ExportedHandler<JobsEnv, unknown>;
