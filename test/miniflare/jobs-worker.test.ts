import { createExecutionContext } from "cloudflare:test";
import { env as testEnv } from "cloudflare:workers";
import { ensureAccountConfig } from "@remit/data-ports/account-config";
import { afterEach, expect, it, vi } from "vitest";
import type { Env, JobsEnv } from "../../src/env";
import appWorker from "../../src/index";
import jobsWorker from "../../src/jobs/index";
import type { QueueEnvelope } from "../../src/queue/routing";
import { addMadeUpMails } from "../fixtures/made-up-mails";
import { personWith } from "../fixtures/person";
import { accountIn } from "../fixtures/tenant-mail";

const env = testEnv as unknown as Env;

afterEach(() => vi.restoreAllMocks());

const personWithMail = async (tenantId: string) => {
  const person = await personWith(tenantId, "JobsWorker");
  const { accountConfigId, inObject } = person;
  const accountId = await inObject(async ({ mail }) => {
    await ensureAccountConfig(mail.accountConfig, accountConfigId);
    return accountIn(mail, accountConfigId);
  });
  return {
    ...person,
    accountId,
    ...(await addMadeUpMails(env, tenantId, accountId, 5)),
    mailsIn: (folderId: string) =>
      inObject(
        (_, { storage }) =>
          storage.sql
            .exec("SELECT count(*) AS mails FROM thread_message WHERE mailbox_id = ?", folderId)
            .one().mails,
      ),
  };
};

it("runs a job of the queue through its own fetch, and logs where it ran and what it cost", async () => {
  const { accountId, api, deliver, emptyFolderId, jobs, mails, mailsIn, subject } =
    await personWithMail("jobs-move");
  const lines = vi.spyOn(console, "info");
  // Answers at once, so the place is known before the job ends.
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("colo=AMS\n"));
  const asked = await api("POST", `/accounts/${accountId}/organize`, {
    matchOperator: "And",
    literalClauses: [{ field: "Subject", value: subject }],
    actionLabelId: "None",
    actionMailboxId: emptyFolderId,
  });
  expect(asked.status).toBe(202);
  const [job] = jobs.splice(0) as [QueueEnvelope];

  expect(await deliver(job)).toBe("Acked");

  expect(await mailsIn(emptyFolderId)).toBe(mails);
  const logged = lines.mock.calls
    .map(([line]) => JSON.parse(String(line)))
    .filter(({ event }) => event === "queue.consume");
  expect(logged).toEqual([
    expect.objectContaining({
      type: "OrganizeJob",
      outcome: "Acked",
      place: "AMS",
      mailCalls: expect.any(Number),
      medianMailCallMs: expect.any(Number),
    }),
  ]);
  expect(logged[0].mailCalls).toBeGreaterThan(mails);
});

it("ticks everybody through its own fetch beside the timer of the app Worker, and logs which one did", async () => {
  const refused = await personWithMail("tick-refused");
  const person = await personWithMail("tick-both");
  for (const { api } of [refused, person]) expect((await api("GET", "/config")).status).toBe(200);
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("colo=AMS\n"));
  const lines = [vi.spyOn(console, "info"), vi.spyOn(console, "error")];
  // The mail object of one person still runs a release with another contract.
  const { TENANT_MAIL } = person.jobsEnv;
  const old = String(TENANT_MAIL.idFromName(refused.tenantId));
  const jobsEnv = {
    ...person.jobsEnv,
    TENANT_MAIL: {
      idFromName: (name: string) => TENANT_MAIL.idFromName(name),
      get: (id: DurableObjectId) =>
        String(id) === old
          ? { mailSql: async () => ({ state: "OtherRelease" }) }
          : TENANT_MAIL.get(id),
    },
  } as unknown as JobsEnv;
  Object.assign(jobsEnv, {
    SELF: {
      fetch: async (url: string, init: RequestInit) =>
        jobsWorker.fetch(new Request(url, init), jobsEnv, createExecutionContext()),
    },
  });
  const timer = { scheduledTime: Date.now() } as ScheduledController;

  await Promise.all([jobsWorker.scheduled(timer, jobsEnv), appWorker.scheduled(timer, env)]);

  const ticks = lines
    .flatMap(({ mock }) => mock.calls)
    .map(([line]) => JSON.parse(String(line)))
    .filter(({ event }) => event === "scheduler.tick")
    .filter(({ tenantId }) => [refused.tenantId, person.tenantId].includes(tenantId));
  const inJobs = { tickedBy: "JobsWorker", mailCalls: expect.any(Number), place: "AMS" };
  const inApp = { tickedBy: "AppWorker", outcome: "Ticked", scanned: 1 };
  expect(ticks).toHaveLength(4);
  expect(ticks).toEqual(
    expect.arrayContaining(
      [
        { ...inJobs, tenantId: refused.tenantId, outcome: "Failed", errorKind: "otherRelease" },
        { ...inJobs, tenantId: person.tenantId, outcome: "Ticked", scanned: 1 },
        { ...inApp, tenantId: refused.tenantId },
        { ...inApp, tenantId: person.tenantId },
      ].map((line) => expect.objectContaining(line)),
    ),
  );
});
