import { env as testEnv } from "cloudflare:workers";
import { ensureAccountConfig } from "@remit/data-ports/account-config";
import { eml, FakeImapServer } from "@remit/mailbox-service/test-helpers/fake-imap";
import { expect, it, vi } from "vitest";
import type { Env } from "../../src/env";
import type { QueueEnvelope } from "../../src/queue/routing";
import { personWith } from "../fixtures/person";
import { accountIn, folderIn, syncFolder } from "../fixtures/tenant-mail";

const env = testEnv as unknown as Env;

const personWithMail = async (tenantId: string) => {
  const person = await personWith(tenantId, "JobsWorker");
  const { accountConfigId, inObject, jobs } = person;
  const server = new FakeImapServer();
  server.addFolder("INBOX");
  for (const id of [1, 2]) {
    server.deliver(
      "INBOX",
      eml({ From: "friend@remit.test", Subject: `Edition ${id}`, "Message-ID": `<${id}@test>` }),
    );
  }
  const mail = await inObject(async (stores) => {
    await ensureAccountConfig(stores.mail.accountConfig, accountConfigId);
    const accountId = await accountIn(stores.mail, accountConfigId);
    const inbox = await folderIn(stores.mail, accountId, "INBOX");
    const archive = await folderIn(stores.mail, accountId, "Archive");
    await syncFolder(stores, server, inbox, accountId, accountConfigId);
    return { accountId, archive };
  });
  jobs.length = 0;
  return { ...person, ...mail };
};

it("runs a job of the queue through its own fetch, and logs where it ran and what it cost", async () => {
  const { accountId, api, archive, deliver, inObject, jobs } = await personWithMail("jobs-move");
  const lines = vi.spyOn(console, "info");
  const asked = await api("POST", `/accounts/${accountId}/organize`, {
    matchOperator: "And",
    literalClauses: [{ field: "Subject", value: "Edition" }],
    actionLabelId: "None",
    actionMailboxId: archive,
  });
  expect(asked.status).toBe(202);
  const [job] = jobs.splice(0) as [QueueEnvelope];

  expect(await deliver(job)).toBe("Acked");

  const inArchive = await inObject(
    (_, { storage }) =>
      storage.sql
        .exec("SELECT count(*) AS mails FROM thread_message WHERE mailbox_id = ?", archive)
        .one().mails,
  );
  expect(inArchive).toBe(2);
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
  expect(logged[0].mailCalls).toBeGreaterThan(1);
});

it("deletes a person from D1 and empties the mail object, also when the job runs twice", async () => {
  const { accountConfigId, api, deliver, inObject, jobs } = await personWithMail("jobs-delete");
  const mails = () =>
    inObject(
      (_, { storage }) => storage.sql.exec("SELECT count(*) AS mails FROM message").one().mails,
    );
  expect(await mails()).toBe(2);
  const asked = await api("DELETE", "/me", { confirmEmail: "jobs-delete@remit.test" });
  expect(asked.status).toBe(202);

  const ran: QueueEnvelope[] = [];
  while (jobs.length > 0) {
    const [job] = jobs.splice(0, 1) as [QueueEnvelope];
    expect(await deliver(job)).toBe("Acked");
    ran.push(job);
  }

  expect(ran.map(({ event }) => event.type)).toEqual(["AccountDelete", "FinalizeAccountDelete"]);
  expect(await mails()).toBe(0);
  const inD1 = env.DB.prepare(
    "SELECT count(*) AS people FROM account_config WHERE account_config_id = ?",
  ).bind(accountConfigId);
  expect(await inD1.first()).toEqual({ people: 0 });
  for (const job of ran) expect(await deliver(job)).toBe("Acked");
});
