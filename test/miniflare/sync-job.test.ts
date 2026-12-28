import { env } from "cloudflare:workers";
import { sql } from "drizzle-orm";
import { expect, it, vi } from "vitest";
import { CLOUDFLARE_SQLITE_LIMITS } from "../../src/api/host-limits";
import { mailContract } from "../../src/commit";
import type { SyncEnv } from "../../src/env";
import { reportedJob } from "../../src/mail/reported-job";
import {
  type MailCall,
  type MailJob,
  type MailSqlStub,
  mailCaller,
  newMailJob,
  runOverMail,
} from "../../src/mail-port/mail-call";
import { openMailStore } from "../../src/mail-port/mail-store";
import { consumeBatch } from "../../src/queue/consume";
import { envelopeOf } from "../../src/queue/routing";

const callOver = (
  stub: () => MailSqlStub,
  contract = mailContract,
  storage: Pick<DurableObjectStorage, "get"> = { get: async () => undefined },
): MailCall => mailCaller({ storage, stub, tenantId: "sync-job", contract, stop: () => {} }).call;

const tenantObject = (): MailSqlStub => env.TENANT_MAIL.get(env.TENANT_MAIL.idFromName("sync-job"));

const refusing = { mailSql: async () => ({ state: "OtherRelease" }) } as unknown as MailSqlStub;

const JOBS = {
  sync: {
    type: "SYNC_MESSAGES",
    eventId: "event",
    timestamp: 1,
    accountId: "account",
    mailboxId: "mailbox",
  },
  mutation: { type: "MOVE_MAIL", accountId: "account", messageId: "message" },
} as const;

const deliver = async (
  call: MailCall,
  handle: () => Promise<void>,
  attempts = 1,
  family: keyof typeof JOBS = "mutation",
) => {
  const message = {
    attempts,
    body: envelopeOf({ tenantId: "tenant", correlationId: "test" }, JOBS[family]),
    ack: vi.fn(),
    retry: vi.fn(),
  };
  const batch = { messages: [message] } as unknown as MessageBatch<unknown>;
  const send = vi.fn();
  await consumeBatch(
    batch,
    { SYNC: { send }, MUTATION_QUEUE: { send } } as unknown as SyncEnv,
    family,
    (envelope, attempt) => {
      const job = newMailJob();
      return reportedJob(family, envelope, attempt, job, () => runOverMail(job, call, handle));
    },
  );
  return { message, send };
};

const readOver = (call: MailCall) =>
  openMailStore(call, CLOUDFLARE_SQLITE_LIMITS).db.get("SELECT 1");

it("sends no SQL once a read of its own storage fails", async () => {
  const stub = vi.fn(tenantObject);
  const replaced = { get: () => Promise.reject(new Error("this object was replaced")) };

  await expect(callOver(stub, mailContract, replaced)([])).rejects.toThrow(
    "this object was replaced",
  );

  expect(stub).not.toHaveBeenCalled();
});

it("never starts a job against an object that has another contract", async () => {
  const call = callOver(tenantObject, "another contract");
  const handle = vi.fn(async () => {});

  const { message, send } = await deliver(call, handle);

  expect(handle).not.toHaveBeenCalled();
  // A new message, so that its next delivery is a first one.
  expect(send).toHaveBeenCalledExactlyOnceWith(message.body, { delaySeconds: 300 });
  expect(message.ack).toHaveBeenCalledOnce();
  expect(message.retry).not.toHaveBeenCalled();
});

it("keeps the count of a job that was cut off and is then refused", async () => {
  const { message, send } = await deliver(callOver(tenantObject, "another contract"), vi.fn(), 2);

  expect(send).not.toHaveBeenCalled();
  expect(message.retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 300 });
});

it("keeps the count of a job that was refused halfway, although its handler hid the error", async () => {
  let switched = false;
  const call = callOver(() => (switched ? refusing : tenantObject()));
  const hidden = vi.fn();

  const { message, send } = await deliver(call, async () => {
    await readOver(call);
    switched = true;
    await readOver(call).catch(hidden);
  });

  expect(hidden).toHaveBeenCalledOnce();
  // The same message, so that its next delivery only ends the change.
  expect(message.retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 300 });
  expect(message.ack).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});

it("sends a sync out again that met the other release, however far it was", async () => {
  const call = callOver(tenantObject, "another contract");

  const { message, send } = await deliver(call, vi.fn(), 2, "sync");

  expect(send).toHaveBeenCalledExactlyOnceWith(message.body, { delaySeconds: 300 });
  expect(message.ack).toHaveBeenCalledOnce();
  expect(message.retry).not.toHaveBeenCalled();
});

it("tries a sync once more, at once, only when it was cut off or did not begin", async () => {
  const call = callOver(tenantObject);
  const failed = await deliver(
    call,
    async () => {
      await readOver(call);
      throw new Error("the mail server said no");
    },
    1,
    "sync",
  );
  expect(failed.message.ack).toHaveBeenCalledOnce();
  expect(failed.message.retry).not.toHaveBeenCalled();

  const lost = { mailSql: () => Promise.reject(new Error("Network connection lost.")) };
  const handle = vi.fn();
  const notBegun = await deliver(
    callOver(() => lost as unknown as MailSqlStub),
    handle,
    1,
    "sync",
  );
  expect(handle).not.toHaveBeenCalled();
  expect(notBegun.message.ack).not.toHaveBeenCalled();
  expect(notBegun.message.retry).toHaveBeenCalledExactlyOnceWith(undefined);

  const cutOff = { attempts: 1, body: failed.message.body, ack: vi.fn(), retry: vi.fn() };
  await consumeBatch(
    { messages: [cutOff] } as unknown as MessageBatch<unknown>,
    {} as SyncEnv,
    "sync",
    () => Promise.reject(new Error("Durable Object reset because its code was updated.")),
  );
  expect(cutOff.ack).not.toHaveBeenCalled();
  expect(cutOff.retry).toHaveBeenCalledExactlyOnceWith(undefined);
});

// Runs the jobs up to the point where each asks for its unit in the same turn.
const runTogether = (
  jobs: readonly MailJob[],
  call: MailCall,
  handle: () => Promise<unknown>,
): Promise<PromiseSettledResult<void>[]> => {
  let started = 0;
  const allStarted = Promise.withResolvers<void>();
  return Promise.allSettled(
    jobs.map((job) =>
      runOverMail(job, call, async () => {
        started += 1;
        if (started === jobs.length) allStarted.resolve();
        await allStarted.promise;
        await handle();
      }),
    ),
  );
};

it("counts a shared call for each of its jobs", async () => {
  const jobs = [newMailJob(), newMailJob()];
  const call = vi.fn(callOver(tenantObject));
  const { db } = openMailStore(call, CLOUDFLARE_SQLITE_LIMITS);

  await runTogether(jobs, call, () => db.get("SELECT 1"));

  // One empty call for each job, and one for the two reads.
  expect(call).toHaveBeenCalledTimes(3);
  expect(jobs.map(({ mailCalls }) => mailCalls)).toEqual([2, 2]);
});

// Each write fills a call. The first one commits, so its job must not run again because
// the call after it breaks.
it("fails only the job whose unit was in the broken call", async () => {
  const jobs = [newMailJob(), newMailJob()];
  let writes = 0;
  const call: MailCall = async (units) => {
    if (units.length > 0) writes += 1;
    if (writes === 2) throw new Error("the connection was lost");
    return units.map(() => ({ state: "Done", results: [null] }));
  };
  const { db } = openMailStore(call, CLOUDFLARE_SQLITE_LIMITS);

  const outcomes = await runTogether(jobs, call, () =>
    db.run(sql`select ${"x".repeat(7 * 1024 * 1024)}`),
  );

  expect(outcomes.map(({ status }) => status)).toEqual(["fulfilled", "rejected"]);
});
