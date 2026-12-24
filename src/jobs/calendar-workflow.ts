import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import type { JobsEnv } from "../env";
import { errorKindOf, messageOf } from "../error-kind";
import { log, logQueueConsume, withLogContext } from "../log";
import type { QueueEnvelope } from "../queue/routing";
import { handOver } from "./hand-over";

const TRIES = 3;
const TRY_MAX_MS = 15 * 60 * 1000;

const family = "calendar";

/**
 * Runs one try. It fails with the kind of its error alone, because the Workflow keeps what a step
 * throws. The log has the rest.
 */
const runOnce = async (env: JobsEnv, envelope: QueueEnvelope, attempt: number): Promise<void> => {
  const started = Date.now();
  // The end of this call ends the run too. A step that runs out of time leaves its run going.
  const report = await handOver(
    env,
    { kind: "InWorkflow", family, envelope, attempt },
    AbortSignal.timeout(TRY_MAX_MS),
  ).catch((error: unknown) => ({
    outcome: "Unreachable" as const,
    errorKind: errorKindOf(error),
    error: messageOf(error),
  }));
  logQueueConsume({
    family,
    type: envelope.event.type,
    attempt,
    durationMs: Date.now() - started,
    ...report,
  });
  if (report.outcome !== "Acked") throw new Error(report.errorKind);
};

/** One job of a connected calendar, on no queue: a long one holds up nobody else's. */
export class CalendarJob extends WorkflowEntrypoint<JobsEnv, QueueEnvelope> {
  override async run(
    { payload }: Readonly<WorkflowEvent<QueueEnvelope>>,
    step: WorkflowStep,
  ): Promise<void> {
    const { correlationId, tenantId, event } = payload;
    const logged = <T>(run: () => T): T => withLogContext({ correlationId, tenantId }, run);
    try {
      await step.do(
        "run the job",
        {
          retries: {
            limit: TRIES - 1,
            // 10 s, then 100 s. The default backoff would multiply what this function answers.
            delay: ({ ctx }) => `${10 ** ctx.attempt} seconds`,
            backoff: "constant",
          },
          // Longer than a try may take, so that its own limit always ends it.
          timeout: TRY_MAX_MS + 60_000,
        },
        ({ attempt }) => logged(() => runOnce(this.env, payload, attempt)),
      );
    } catch (error) {
      await step.do("after the last try", async () =>
        logged(() =>
          log.error("calendar job given up", {
            event: "calendar.givenUp",
            type: event.type,
            errorKind: messageOf(error),
          }),
        ),
      );
      // Fails the Workflow, so Cloudflare keeps it as long as a failed one.
      throw error;
    }
  }
}
