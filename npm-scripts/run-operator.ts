import { spawnSync } from "node:child_process";
import { join } from "node:path";

// Wrangler asks again and again when Cloudflare refuses it for some reasons, so a refusal can hang.
const TIMEOUT_MS = 2 * 60_000;

/** Runs `npm run operator` and gives its answer. It throws when the command fails or hangs. */
export const runOperator = <T>(stage: string, verb: string, ...args: readonly string[]): T => {
  const run = spawnSync(
    process.execPath,
    [join(import.meta.dirname, "operator.mjs"), stage, verb, ...args],
    { stdio: ["ignore", "pipe", "inherit"], encoding: "utf8", timeout: TIMEOUT_MS },
  );
  if (run.error) throw run.error;
  if (run.status !== 0) {
    throw new Error(`operator ${verb} exited with ${run.status ?? run.signal}: ${run.stdout}`);
  }
  return JSON.parse(run.stdout) as T;
};
