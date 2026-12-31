import { deriveAccountConfigId } from "@remit/data-ports/id";
import type { SchedulerTickResult } from "@remit/imap-worker/scheduler-tick";
import { d1Queries } from "../db/client";
import type { JobsEnv } from "../env";
import { annotateLog } from "../log";
import { queueingContext } from "../mail/process-context";
import { undoableSince } from "../mail/restore";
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
      schedulerTick(
        client,
        queueingContext(env, tenantId),
        deriveAccountConfigId(tenantId),
        now,
        // The sweep would report the files that an undo needs as deleted, on every tick.
        undoableSince(restored()) !== undefined,
      ),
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
