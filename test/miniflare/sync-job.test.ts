import { env } from "cloudflare:workers";
import { sql } from "drizzle-orm";
import { expect, it, vi } from "vitest";
import { CLOUDFLARE_SQLITE_LIMITS } from "../../src/api/host-limits";
import { commit } from "../../src/commit";
import type { Env } from "../../src/env";
import { reportedJob } from "../../src/mail/mail-jobs";
import { consumeBatch } from "../../src/queue/consume";
import { envelopeOf } from "../../src/queue/routing";
import {
  landingCaller,
  type MailCall,
  type MailJob,
  type MailSqlStub,
  mailCaller,
  newMailJob,
  runOverMail,
} from "../../src/sync/mail-call";
import { openMailStore } from "../../src/sync/mail-store";

const storage = { get: async () => undefined };

const tenantObject = (): MailSqlStub => env.TENANT_MAIL.get(env.TENANT_MAIL.idFromName("sync-job"));

// A real object whose class has no mailSql, as the tenant object had before this release.
const objectWithoutMailSql = (): MailSqlStub => {
  const { OLD_TENANT_MAIL: old } = env as unknown as { OLD_TENANT_MAIL: Env["TENANT_MAIL"] };
  return old.get(old.idFromName("sync-job"));
};

const refusing = { mailSql: async () => ({ state: "OtherRelease" }) } as unknown as MailSqlStub;

const deliver = async (call: MailCall, handle: () => Promise<void>) => {
  const message = {
    attempts: 1,
    body: envelopeOf(
      { tenantId: "tenant", correlationId: "test" },
      {
        type: "SYNC_MESSAGES",
        eventId: "event",
        timestamp: 1,
        accountId: "account",
        mailboxId: "mailbox",
      },
    ),
    ack: vi.fn(),
    retry: vi.fn(),
  };
  const batch = { messages: [message] } as unknown as MessageBatch<unknown>;
  await consumeBatch(batch, "sync", (envelope, attempt) => {
    const job = newMailJob();
    return reportedJob("sync", envelope, attempt, job, () => runOverMail(job, call, handle));
  });
  return message;
};

const readOver = (call: MailCall) =>
  openMailStore(call, CLOUDFLARE_SQLITE_LIMITS).db.get("SELECT 1");

it("sends no SQL once a read of its own storage fails", async () => {
  const stub = vi.fn(tenantObject);
  const replaced = { get: () => Promise.reject(new Error("this object was replaced")) };

  await expect(mailCaller(replaced, stub, commit)([])).rejects.toThrow("this object was replaced");

  expect(stub).not.toHaveBeenCalled();
});

it.each([
  ["runs another release", mailCaller(storage, tenantObject, "another release")],
  ["has no mailSql", mailCaller(storage, objectWithoutMailSql, commit)],
])("never starts a job against an object that %s", async (_object, call) => {
  const handle = vi.fn(async () => {});

  const message = await deliver(call, handle);

  expect(handle).not.toHaveBeenCalled();
  expect(message.ack).not.toHaveBeenCalled();
  expect(message.retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 200 });
});

it("sends a job back that was refused halfway, although its handler hid the error", async () => {
  let switched = false;
  const call = mailCaller(storage, () => (switched ? refusing : tenantObject()), commit);
  const hidden = vi.fn();

  const message = await deliver(call, async () => {
    await readOver(call);
    switched = true;
    await readOver(call).catch(hidden);
  });

  expect(hidden).toHaveBeenCalledOnce();
  expect(message.ack).not.toHaveBeenCalled();
  expect(message.retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 200 });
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
  const call = vi.fn(mailCaller(storage, tenantObject, commit));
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

it("never makes a call of a send again against another release", async () => {
  const call = vi.fn(mailCaller(storage, () => refusing, commit));

  await expect(landingCaller(call)([])).rejects.toMatchObject({ name: "OtherReleaseError" });

  expect(call).toHaveBeenCalledOnce();
});
