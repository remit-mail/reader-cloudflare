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
  async fetch(request: Request, env: JobsEnv): Promise<Response> {
    const place = placeOf();
    const report = await runQueuedJob(env, await request.json<QueuedJob>());
    return Response.json({ ...report, place: place.seen });
  },

  async queue(batch: MessageBatch<unknown>, env: JobsEnv): Promise<void> {
    const role = roleOfQueue(batch.queue);
    if (role.kind !== "consumed" || !isJobsFamily(role.family)) return refuseQueue(batch);
    const { family } = role;
    await consumeBatch(batch, family, (envelope, attempt) =>
      handOver(env, { kind: "Queued", family, envelope, attempt }),
    );
  },
} satisfies ExportedHandler<JobsEnv, unknown>;
