import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import type { JobsEnv } from "../env";
import { messageOf } from "../error-kind";
import { log, withLogContext } from "../log";
import { deliverOnce } from "../queue/consume";
import {
  type CalendarJobEvent,
  OTHER_RELEASE_DELAY_SECONDS,
  type QueueEnvelope,
  retryDelaySeconds,
} from "../queue/routing";
import { CALENDAR_JOB_TRIES } from "./calendar-jobs";
import { handOver } from "./hand-over";

const RUN_MAX_MS = 15 * 60 * 1000;
// Longer than a run may take, so that its own limit always ends it.
const STEP_MAX_MS = RUN_MAX_MS + 60_000;

const family = "calendar";

type CalendarEnvelope = QueueEnvelope<CalendarJobEvent>;

/**
 * Hands a job to a run and waits for its end. The answer says whether it has to wait for an earlier
 * edit of the same event, and that is no failure. It fails with the kind of the error alone, because the
 * Workflow keeps what a step throws. The log has the rest.
 */
const runOnce = async (
  env: JobsEnv,
  kind: "InWorkflow" | "GivenUp",
  job: CalendarEnvelope,
  attempt: number,
): Promise<boolean> => {
  const report = await deliverOnce(family, job, attempt, (envelope) =>
    // The end of this call ends the run too. A step that runs out of time leaves its run going.
    handOver(env, { kind, family, envelope, attempt }, AbortSignal.timeout(RUN_MAX_MS)),
  );
  if (report.outcome === "Acked") return false;
  if (report.errorKind === "earlierChange") return true;
  throw new Error(report.errorKind);
};

/** One job of a connected calendar, on no queue: a long one holds up nobody else's. */
export class CalendarJob extends WorkflowEntrypoint<JobsEnv, CalendarEnvelope> {
  override async run(
    { payload }: Readonly<WorkflowEvent<CalendarEnvelope>>,
    step: WorkflowStep,
  ): Promise<void> {
    const { correlationId, tenantId, event } = payload;
    try {
      const run = () =>
        step.do(
          "run the job",
          {
            retries: {
              limit: CALENDAR_JOB_TRIES - 1,
              // The default backoff would multiply what this function answers.
              delay: ({ ctx, error }) =>
                `${messageOf(error) === "otherRelease" ? OTHER_RELEASE_DELAY_SECONDS : retryDelaySeconds(family, ctx.attempt)} seconds`,
              backoff: "constant",
            },
            timeout: STEP_MAX_MS,
          },
          ({ attempt }) => runOnce(this.env, "InWorkflow", payload, attempt),
        );
      while (await run()) await step.sleep("wait for the earlier edit", "10 seconds");
    } catch (error) {
      // A step of its own, because the next one can be tried again.
      await step.do("log that it gave up", async () => {
        withLogContext({ correlationId, tenantId }, () =>
          log.error("calendar job given up", {
            event: "calendar.givenUp",
            type: event.type,
            errorKind: messageOf(error),
          }),
        );
      });
      await step.do("after the last try", { timeout: STEP_MAX_MS }, ({ attempt }) =>
        runOnce(this.env, "GivenUp", payload, attempt),
      );
      // Fails the Workflow, so Cloudflare keeps it as long as a failed one.
      throw error;
    }
  }
}
