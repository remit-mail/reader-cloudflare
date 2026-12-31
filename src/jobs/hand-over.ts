import type { JobsEnv } from "../env";
import type { ConsumeReport } from "../log";
import type { HandedJob } from "./run";
import type { Tick } from "./tick";

/**
 * Cloudflare places only the `fetch` of a Worker near the data. A queue consumer runs in the western
 * US, so it hands each job to this Worker's own `fetch`, and so do a Workflow and the timer. The
 * Worker has no public address.
 */
const runNearData = async (
  env: JobsEnv,
  job: HandedJob | Tick,
  signal?: AbortSignal,
): Promise<Response> => {
  const response = await env.SELF.fetch("https://jobs.internal/run", {
    method: "POST",
    body: JSON.stringify(job),
    ...(signal && { signal }),
  });
  if (!response.ok) throw new Error(`the job run answered ${response.status}`);
  return response;
};

export const handOver = async (
  env: JobsEnv,
  job: HandedJob,
  signal?: AbortSignal,
): Promise<ConsumeReport> => (await runNearData(env, job, signal)).json();

export const handOverTick = async (env: JobsEnv, now: number): Promise<void> => {
  await runNearData(env, { kind: "Tick", now });
};
