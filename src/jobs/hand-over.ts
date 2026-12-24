import type { JobsEnv } from "../env";
import type { ConsumeReport } from "../log";
import type { HandedJob } from "./run";

/**
 * Cloudflare places only the `fetch` of a Worker near the data. A queue consumer runs in the western
 * US, so it hands each job to this Worker's own `fetch`, and so does a Workflow. The Worker has no
 * public address.
 */
export const handOver = async (
  env: JobsEnv,
  job: HandedJob,
  signal?: AbortSignal,
): Promise<ConsumeReport> => {
  const response = await env.SELF.fetch("https://jobs.internal/run", {
    method: "POST",
    body: JSON.stringify(job),
    ...(signal && { signal }),
  });
  if (!response.ok) throw new Error(`the job run answered ${response.status}`);
  return response.json();
};
