import { env as testEnv } from "cloudflare:workers";
import { ensureAccountConfig } from "@remit/data-ports/account-config";
import { expect, it, vi } from "vitest";
import type { Env } from "../../src/env";
import { addMadeUpMails } from "../../src/made-up-mails";
import type { QueueEnvelope } from "../../src/queue/routing";
import { personWith } from "../fixtures/person";
import { accountIn } from "../fixtures/tenant-mail";

const env = testEnv as unknown as Env;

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

it("deletes a person from D1, R2 and the mail object, also when the job runs twice", async () => {
  const { accountConfigId, api, deliver, inObject, jobs } = await personWithMail("jobs-delete");
  expect((await api("DELETE", "/me", { confirmEmail: "jobs-delete@remit.test" })).status).toBe(202);
  const ran: QueueEnvelope[] = [];
  while (jobs.length > 0) {
    const [job] = jobs.splice(0, 1) as [QueueEnvelope];
    expect(await deliver(job)).toBe("Acked");
    ran.push(job);
  }

  expect(ran.map(({ event }) => event.type)).toEqual(["AccountDelete", "FinalizeAccountDelete"]);
  const left = await inObject(
    (_, { storage }) => storage.sql.exec("SELECT count(*) AS mails FROM message").one().mails,
  );
  expect(left).toBe(0);
  const inD1 = env.DB.prepare(
    "SELECT count(*) AS people FROM account_config WHERE account_config_id = ?",
  ).bind(accountConfigId);
  expect(await inD1.first()).toEqual({ people: 0 });
  expect((await env.MAIL.list({ prefix: `accounts/${accountConfigId}/` })).objects).toEqual([]);
  for (const job of ran) expect(await deliver(job)).toBe("Acked");
});
