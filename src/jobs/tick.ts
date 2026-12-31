import type { SchedulerTickResult } from "@remit/imap-worker/scheduler-tick";
import { d1Queries } from "../db/client";
import type { JobsEnv } from "../env";
import { annotateLog } from "../log";
import { schedulerTick } from "../mail/scheduler-tick";
import { newMailJob, runOverMail } from "../mail-port/mail-call";
import type { placeOf } from "./place";
import { openRun } from "./run";

/** The five-minute tick of all people, as the timer hands it to this Worker's own `fetch`. */
export interface Tick {
  readonly kind: "Tick";
  readonly now: number;
}

/** Ticks one person over the mail port. All it holds ends with the tick. */
export const tickOverMail = async (
  env: JobsEnv,
  tenantId: string,
  now: number,
  place: ReturnType<typeof placeOf>,
): Promise<SchedulerTickResult> => {
  const job = newMailJob();
  try {
    const { call, restored, client } = await openRun(env, tenantId);
    return await runOverMail(job, call, () =>
      schedulerTick(client, env, tenantId, now, restored()),
    );
  } finally {
    const { mailCalls, slowestMailCallMs, medianMailCallMs } = job;
    annotateLog({
      mailCalls,
      slowestMailCallMs,
      medianMailCallMs,
      d1Queries: d1Queries(),
      place: place.seen,
    });
  }
};
