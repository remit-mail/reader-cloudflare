import { CALENDAR_SECOND_DELIVERY_SECONDS } from "../api/host-limits";
import type { JobsEnv } from "../env";
import { installRemitLogger } from "../log";
import { consumeBatch, refuseQueue } from "../queue/consume";
import { consumeDeadLetters } from "../queue/dead-letter";
import { roleOfQueue } from "../queue/routing";
import { tickEveryTenant } from "../scheduler";
import { handOver, handOverTick } from "./hand-over";
import { placeOf } from "./place";
import { type HandedJob, isJobsFamily, runJob } from "./run";
import { type Tick, tickOverMail } from "./tick";

installRemitLogger();

// Cloudflare finds the class of the Workflow here.
export { CalendarJob } from "./calendar-workflow";

export default {
  async fetch(request: Request, env: JobsEnv, ctx: ExecutionContext): Promise<Response> {
    const place = placeOf();
    const job = await request.json<HandedJob | Tick>();
    if (job.kind === "Tick") {
      await tickEveryTenant(env, job.now, "JobsWorker", (tenantId, now) =>
        tickOverMail(env, tenantId, now, place),
      );
      return new Response();
    }
    const run = runJob(env, job);
    // A consumer that ended early is gone after 30 s, as long as a feed may hang. This gives the run
    // up to 30 s more, so it can still store what it read. A Workflow waits for its run, which must be
    // over before the next try starts.
    if (job.kind === "Queued" && job.family === "calendar") ctx.waitUntil(run);
    return Response.json({ ...(await run), place: place.seen });
  },

  async queue(batch: MessageBatch<unknown>, env: JobsEnv, ctx: ExecutionContext): Promise<void> {
    const role = roleOfQueue(batch.queue);
    if (role.kind === "deadLetter") {
      return consumeDeadLetters(batch, (letter) =>
        handOver(env, { kind: "DeadLetter", ...letter }),
      );
    }
    if (role.kind !== "consumed" || !isJobsFamily(role.family)) return refuseQueue(batch);
    const { family } = role;
    const consume = () =>
      consumeBatch(batch, env, family, (envelope, attempt) =>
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

  scheduled(controller: ScheduledController, env: JobsEnv): Promise<void> {
    return handOverTick(env, controller.scheduledTime);
  },
} satisfies ExportedHandler<JobsEnv, unknown>;
