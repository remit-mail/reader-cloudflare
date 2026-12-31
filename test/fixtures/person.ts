import {
  createExecutionContext,
  createMessageBatch,
  getQueueResult,
  runInDurableObject,
} from "cloudflare:test";
import { env as testEnv } from "cloudflare:workers";
import type { UserIdentity } from "@remit/backend/serve";
import { deriveAccountConfigId } from "@remit/data-ports/id";
import { vi } from "vitest";
import type { Env, JobsEnv, SyncEnv } from "../../src/env";
import worker from "../../src/index";
import jobsWorker from "../../src/jobs/index";
import { tickOverMail } from "../../src/jobs/tick";
import type { TenantMail } from "../../src/mail/tenant-mail";
import { FAMILY_OF, isJobFamily, type QueueEnvelope, roleOfQueue } from "../../src/queue/routing";
import type { TickedBy } from "../../src/scheduler";
import syncWorker from "../../src/sync/index";
import { storesOf, type TenantStores } from "./tenant-mail";

const env = testEnv as unknown as Env & SyncEnv;

/** Signs upload links and sign-ins, so the Worker of a test and the object have to share it. */
export const SIGNING_SECRET = { get: async () => "a-test-secret-of-at-least-32-characters" };

interface Delivery {
  /** The Worker that takes the sends, the fanout queue or the dead letters. */
  readonly takenBy?: TickedBy;
  /** Bindings of that Worker to replace. */
  readonly bindings?: Partial<JobsEnv>;
}

/**
 * A signed-in person whose queued jobs are kept here until a test runs them. `fanoutIn` is the
 * Worker that takes the fanout queue. The jobs Worker takes the calendar queue and the dead letters,
 * the sync Worker the jobs for the mail server, and the app Worker the sends, as on the way back.
 */
export const personWith = async (tenantId: string, fanoutIn: TickedBy = "AppWorker") => {
  // A stopped object breaks its stub, so each call takes a new one.
  const stub = () => env.TENANT_MAIL.get(env.TENANT_MAIL.idFromName(tenantId));
  const accountConfigId = deriveAccountConfigId(tenantId);
  const identity: UserIdentity = {
    kind: "user",
    accountConfigId,
    sub: tenantId,
    email: `${tenantId}@remit.test`,
  };
  const jobs: QueueEnvelope[] = [];
  const retries: Parameters<Message["retry"]>[] = [];
  // The bell for the search index can ring before or after a test starts to look at its jobs.
  const keep = (job: QueueEnvelope) => job.event.type !== "SearchFill" && jobs.push(job);
  const queue = {
    send: async (job: QueueEnvelope) => void keep(job),
    sendBatch: async (batch: { body: QueueEnvelope }[]) => {
      for (const { body } of batch) keep(body);
    },
  };

  const signInsDeleted: string[] = [];
  const LOGIN_OPERATOR = {
    deletePerson: async (email: string) => void signInsDeleted.push(email),
  };

  const queues = {
    SYNC: queue,
    BODY_QUEUE: queue,
    MUTATION_QUEUE: queue,
    SMTP_QUEUE: queue,
    FANOUT_QUEUE: queue,
    CALENDAR_QUEUE: queue,
  };
  const jobsEnvWith = (bindings: Partial<JobsEnv> = {}): JobsEnv => {
    const own: JobsEnv = {
      ...env,
      ...(queues as unknown as Pick<JobsEnv, keyof typeof queues>),
      MASTER_KEY: { get: async () => String(env.MASTER_KEY) } as SecretsStoreSecret,
      SELF: {
        fetch: async (url: string, init: RequestInit) =>
          jobsWorker.fetch(new Request(url, init), own, createExecutionContext()),
      } as unknown as Fetcher,
      ...bindings,
    };
    return own;
  };
  const jobsEnv = jobsEnvWith();

  const inObject = <T>(
    run: (stores: TenantStores, state: DurableObjectState) => T | Promise<T>,
  ): Promise<T> =>
    runInDurableObject(stub(), (object: TenantMail, state) => {
      Object.assign((object as unknown as { env: object }).env, {
        ...queues,
        LOGIN_OPERATOR,
        MCP_AUTH_SECRET: SIGNING_SECRET,
      });
      return run(storesOf(object), state);
    });
  // A stopped object comes back without the queues of the test.
  const bindQueues = () => inObject(() => {});

  await bindQueues();

  return {
    tenantId,
    accountConfigId,
    jobs,
    queues,
    jobsEnv,
    /** The addresses whose sign-in the login Worker was asked to delete. */
    signInsDeleted,
    /** The arguments of each `message.retry` a delivery ended with. */
    retries,
    inObject,
    /** Stops the object at its next send, just before or just after the job is on the queue. */
    stopAtSend: (moment: "before" | "after") =>
      runInDurableObject(stub(), (object: TenantMail, state) => {
        Object.assign((object as unknown as { env: object }).env, {
          SMTP_QUEUE: {
            send: async (job: QueueEnvelope) => {
              // Cloudflare lets nothing out of an object before its writes are stored.
              await state.storage.sync();
              if (moment === "after") jobs.push(job);
              state.abort();
            },
          },
        });
      }),
    api: (method: string, path: string, body?: unknown): Promise<Response> =>
      stub().api(
        new Request(`http://localhost/api${path}`, {
          method,
          headers: { "content-type": "application/json" },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
        identity,
        false,
        tenantId,
        "test",
        "Host",
      ),
    /** This person's part of a five-minute tick, as the timer of one Worker or the other runs it. */
    tick: async (tickedBy: TickedBy, now = Date.now()) => {
      await bindQueues();
      return tickedBy === "AppWorker"
        ? stub().schedulerTick(tenantId, now, "tick")
        : tickOverMail(jobsEnv, tenantId, now, { seen: undefined });
    },
    deliver: async (
      job: QueueEnvelope,
      attempts = 1,
      queue: string = FAMILY_OF[job.event.type],
      {
        takenBy = queue === "smtp" ? "AppWorker" : queue === "fanout" ? fanoutIn : "JobsWorker",
        bindings,
      }: Delivery = {},
    ): Promise<"Acked" | "Retried"> => {
      const batch = createMessageBatch(`test-${queue}`, [
        { id: `${tenantId}-${queue}`, timestamp: new Date(), attempts, body: job },
      ]);
      const [message] = batch.messages;
      if (message === undefined) throw new Error("the batch is empty");
      // The queue result of the test pool leaves the delay out.
      const retry = vi.spyOn(message, "retry");
      await bindQueues();
      const ctx = createExecutionContext();
      const role = roleOfQueue(batch.queue);
      const isMailJob = role.kind === "consumed" && isJobFamily(role.family);
      await (["smtp", "calendar", "fanout", "dlq"].includes(queue) && takenBy === "JobsWorker"
        ? jobsWorker.queue(batch, jobsEnvWith(bindings), ctx)
        : (isMailJob ? syncWorker : worker).queue(batch, {
            ...env,
            ...queues,
            ...bindings,
          } as typeof env));
      retries.push(...retry.mock.calls);
      const { explicitAcks } = await getQueueResult(batch, ctx);
      return explicitAcks.length === 1 ? "Acked" : "Retried";
    },
  };
};
