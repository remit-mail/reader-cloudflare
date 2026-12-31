import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { env as testEnv } from "cloudflare:workers";
import { ensureAccountConfig } from "@remit/data-ports/account-config";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import type { Env, JobsEnv } from "../../src/env";
import worker from "../../src/index";
import jobsWorker from "../../src/jobs/index";
import type { TenantMail } from "../../src/mail/tenant-mail";
import { envelopeOf, type QueueEnvelope } from "../../src/queue/routing";
import { personWith } from "../fixtures/person";
import { accountIn } from "../fixtures/tenant-mail";

const env = testEnv as unknown as Env;

/** Production's place for the dead letters, and its way back. */
const PLACES = ["JobsWorker", "AppWorker"] as const;
type Place = (typeof PLACES)[number];

const NOT_FILED = {
  status: "unfiled",
  sentAt: 2,
  lastError: expect.stringContaining("couldn't store a copy in Sent"),
};

afterEach(() => vi.restoreAllMocks());

/** Someone whose mail went out, and the job for its copy in Sent, which the queue gave up on. */
const personWithUnfiledMail = async (tenantId: string) => {
  const { accountConfigId, inObject, jobsEnv } = await personWith(tenantId);
  const { accountId, outboxMessageId, claimedAt } = await inObject(async ({ mail }) => {
    await ensureAccountConfig(mail.accountConfig, accountConfigId);
    const accountId = await accountIn(mail, accountConfigId);
    const { outboxMessageId } = await mail.outboxMessage.create({
      accountId,
      accountConfigId,
      fromAddress: "me@example.test",
      toAddresses: ["recipient@remit.test"],
      messageIdValue: "<once@remit.test>",
      status: "queued",
    });
    const claimed = await mail.outboxMessage.update(accountConfigId, outboxMessageId, {
      status: "sending",
    });
    return { accountId, outboxMessageId, claimedAt: claimed.updatedAt };
  });
  const letter = envelopeOf(
    { tenantId, correlationId: "dead-letter" },
    {
      type: "APPEND_SENT_MESSAGE",
      eventId: "filing",
      timestamp: 0,
      accountId,
      outboxMessageId,
      accepted: { claimedAt, sentAt: 2, smtpMessageId: "<once@remit.test>" },
    },
  );

  /** Gives the dead letter to one of the Workers, with some of its bindings replaced. */
  const deliver = async (place: Place, attempts = 1, bindings: Partial<JobsEnv> = {}) => {
    const batch = createMessageBatch<QueueEnvelope>("test-dlq", [
      { id: tenantId, timestamp: new Date(), attempts, body: letter },
    ]);
    const [message] = batch.messages;
    if (message === undefined) throw new Error("the batch is empty");
    // The queue result of the test pool leaves the delay out.
    const retry = vi.spyOn(message, "retry");
    if (place === "AppWorker") {
      await worker.queue(batch, { ...env, ...bindings } as Env);
    } else {
      const own: JobsEnv = {
        ...jobsEnv,
        SELF: {
          fetch: async (url: string, init: RequestInit) =>
            jobsWorker.fetch(new Request(url, init), own, createExecutionContext()),
        } as unknown as Fetcher,
        ...bindings,
      };
      await jobsWorker.queue(batch, own, createExecutionContext());
    }
    const { explicitAcks } = await getQueueResult(batch, createExecutionContext());
    return { acked: explicitAcks.length === 1, retries: retry.mock.calls };
  };

  return {
    deliver,
    mail: () => inObject(({ mail }) => mail.outboxMessage.get(accountConfigId, outboxMessageId)),
    parked: async () =>
      (
        await env.DB.prepare("SELECT type, body FROM dead_letter WHERE tenant_id = ?")
          .bind(tenantId)
          .all<{ type: string; body: string }>()
      ).results.map(({ type, body }) => ({ type, ...JSON.parse(body) })),
    asParked: {
      type: "APPEND_SENT_MESSAGE",
      correlationId: "dead-letter",
      eventId: "filing",
      accountId,
      outboxMessageId,
    },
  };
};

const ACKED = { acked: true, retries: [] };
const retriedAfter = (delaySeconds: number) => ({ acked: false, retries: [[{ delaySeconds }]] });

type MailObject = Pick<DurableObjectStub<TenantMail>, "mailSql" | "settleDeadFiling">;

/** The mail database behind something that gets in the way of its calls. */
const mailBehind = (wrap: (stub: MailObject) => Partial<MailObject>) =>
  ({
    idFromName: (name: string) => env.TENANT_MAIL.idFromName(name),
    get: (id: DurableObjectId) => wrap(env.TENANT_MAIL.get(id)),
  }) as unknown as JobsEnv["TENANT_MAIL"];

it.each(PLACES)("settles the mail while no dead letter can be kept: %s", async (place) => {
  const person = await personWithUnfiledMail(`no-parking-${place}`);
  await env.DB.exec(
    "CREATE TRIGGER no_parking BEFORE INSERT ON dead_letter BEGIN SELECT RAISE(ABORT, 'no parking'); END",
  );
  const park = () => env.DB.exec("DROP TRIGGER IF EXISTS no_parking");
  onTestFinished(async () => void (await park()));

  expect(await person.deliver(place, 1)).toEqual(retriedAfter(10));
  expect(await person.mail()).toMatchObject(NOT_FILED);
  expect(await person.deliver(place, 3)).toEqual(retriedAfter(1000));
  expect(await person.parked()).toEqual([]);

  await park();
  expect(await person.deliver(place, 4)).toEqual(ACKED);
  expect(await person.mail()).toMatchObject(NOT_FILED);
  expect(await person.parked()).toEqual([person.asParked]);
});

const down = () => Promise.reject(new Error("the mail database is down"));

it.each([
  ["is down", "JobsWorker", { mailSql: down }],
  ["is down", "AppWorker", { settleDeadFiling: down }],
  // As long as it runs the release before, after one that changed the mail contract.
  ["refuses", "JobsWorker", { mailSql: async () => ({ state: "OtherRelease" as const }) }],
] as const)(
  "keeps the dead letter while the mail database %s: %s",
  async (what, place, answers) => {
    const person = await personWithUnfiledMail(`mail-${what}-${place}`);
    const bindings = { TENANT_MAIL: mailBehind(() => answers) };

    expect(await person.deliver(place, 1, bindings)).toEqual(retriedAfter(10));
    expect(await person.parked()).toEqual([person.asParked]);
    expect(await person.mail()).toMatchObject({ status: "sending" });

    expect(await person.deliver(place, 2)).toEqual(ACKED);
    expect(await person.mail()).toMatchObject(NOT_FILED);
    expect(await person.parked()).toEqual([person.asParked]);
  },
);

it("waits before the next try when the run near the data can't start", async () => {
  const person = await personWithUnfiledMail("no-run");
  const SELF = { fetch: down } as unknown as Fetcher;

  expect(await person.deliver("JobsWorker", 2, { SELF })).toEqual(retriedAfter(100));
  expect(await person.deliver("JobsWorker", 3)).toEqual(ACKED);
  expect(await person.mail()).toMatchObject(NOT_FILED);
});

it.each(["before", "after"] as const)(
  "shows the mail on the next try when a call to its database breaks %s it arrives",
  async (moment) => {
    let calls = Number.POSITIVE_INFINITY;
    for (let broken = 1; broken <= calls; broken += 1) {
      const person = await personWithUnfiledMail(`cut-${moment}-${broken}`);
      let made = 0;
      const TENANT_MAIL = mailBehind((stub) => ({
        mailSql: async (...asked) => {
          made += 1;
          if (made !== broken) return stub.mailSql(...asked);
          if (moment === "after") await stub.mailSql(...asked);
          return down();
        },
      }));

      const first = await person.deliver("JobsWorker", 1, { TENANT_MAIL });
      if (made < broken) {
        calls = made;
        expect(first).toEqual(ACKED);
      } else {
        expect(first).toEqual(retriedAfter(10));
        expect(await person.deliver("JobsWorker", 2)).toEqual(ACKED);
      }
      expect(await person.mail()).toMatchObject(NOT_FILED);
    }
    expect(calls).toBeGreaterThan(2);
  },
);

it("ends the same when both Workers have the dead letter at once, as while its queue moves", async () => {
  const person = await personWithUnfiledMail("both");

  await Promise.all(PLACES.map((place) => person.deliver(place)));

  for (const place of PLACES) expect(await person.deliver(place, 2)).toEqual(ACKED);
  expect(await person.mail()).toMatchObject(NOT_FILED);
  expect(await person.parked()).toEqual([person.asParked]);
});

it("logs the queue the job was on, where its dead letter was settled and what that cost", async () => {
  const person = await personWithUnfiledMail("logged");
  // Answers at once, so the place is known before the run ends.
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("colo=AMS\n"));
  const lines = [vi.spyOn(console, "error"), vi.spyOn(console, "info")];

  await person.deliver("JobsWorker");

  const logged = lines
    .flatMap(({ mock }) => mock.calls)
    .map(([line]) => JSON.parse(String(line)))
    .filter(({ event }) => event === "queue.dlq" || event === "queue.consume");
  const type = "APPEND_SENT_MESSAGE";
  expect(logged).toEqual([
    expect.objectContaining({ event: "queue.dlq", family: "mutation", type }),
    expect.objectContaining({
      event: "queue.consume",
      family: "dlq",
      type,
      outcome: "Acked",
      place: "AMS",
      mailCalls: 3,
      d1Queries: 1,
    }),
  ]);
});
