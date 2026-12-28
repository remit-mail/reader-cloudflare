import { env as testEnv } from "cloudflare:workers";
import { eml, FakeImapServer } from "@remit/mailbox-service/test-helpers/fake-imap";
import { expect, it, vi } from "vitest";
import { BODY_BATCH_SIZE } from "../../src/api/host-limits";
import type { MailEnv } from "../../src/env";
import { queueProducer } from "../../src/queue/producer";
import { envelopeOf, type QueueEnvelope, type ReaderEvent } from "../../src/queue/routing";
import { personOn } from "../fixtures/person-on-server";
import { folderIn } from "../fixtures/tenant-mail";

const textJob = (eventId: string, more = {}): { body: ReaderEvent } => ({
  body: {
    type: "SYNC_MESSAGE_BODY",
    eventId,
    timestamp: 1,
    accountId: "account",
    mailboxId: "mailbox",
    messageIds: ["mail"],
    ...more,
  },
});

it("queues the texts of new mail and those a person asks for, and no old mail", async () => {
  const queued: string[] = [];
  const keep = ({ event }: QueueEnvelope) =>
    void queued.push("eventId" in event ? event.eventId : event.type);
  const env = {
    ...testEnv,
    BODY_QUEUE: {
      send: async (job: QueueEnvelope) => keep(job),
      sendBatch: async (batch: { body: QueueEnvelope }[]) =>
        batch.forEach(({ body }) => {
          keep(body);
        }),
    },
  } as unknown as MailEnv;
  const jobs = [
    textJob("new"),
    textJob("old", { isOldMail: true }),
    textJob("asked for", { force: true }),
  ];

  const producer = queueProducer("Standard", env, "old-mail");
  for (const job of jobs) await producer.send(job);
  await producer.sendBatch(jobs);

  expect(queued).toEqual(["new", "asked for", "new", "asked for"]);
});

/** Someone whose Inbox holds more old mail than one job takes, all of it still without its text. */
const personWithOldMail = async (tenantId: string) => {
  const server = new FakeImapServer();
  server.addFolder("INBOX");
  const internalDate = new Date("2024-12-07T10:00:00Z");
  for (let n = 0; n <= BODY_BATCH_SIZE; n++) {
    server.deliver("INBOX", eml({ "Message-ID": `<${n}@remit.test>` }), { internalDate });
  }
  const person = await personOn(tenantId, server);
  const { accountId, deliver, inObject, startSync } = person;
  const mailboxId = await inObject(({ mail }) => folderIn(mail, accountId, "INBOX"));
  const run = async (event: ReaderEvent) => {
    const job = envelopeOf({ tenantId, correlationId: "test" }, event) as QueueEnvelope;
    expect(await deliver(job)).toBe("Acked");
  };
  const stamp = () => ({ eventId: crypto.randomUUID(), timestamp: Date.now(), accountId });
  const asked = vi.spyOn((await startSync()).queues.body, "send");
  return {
    ...person,
    asked,
    run,
    listFolder: () => run({ ...stamp(), type: "SYNC_MESSAGES", mailboxId }),
    syncAccount: () => run({ ...stamp(), type: "SYNC_MAILBOXES", explicitRequest: true }),
    withoutText: () =>
      inObject(async ({ mail }) => {
        const mails = await mail.message.listAllByMailbox(mailboxId);
        return mails.filter(({ bodyStorageKey }) => !bodyStorageKey).length;
      }),
  };
};

const textJobs = (jobs: readonly QueueEnvelope[]) =>
  jobs.filter(({ event }) => event.type === "SYNC_MESSAGE_BODY");

it("asks once for the old mail of an account, and keeps its texts known as missing", async () => {
  const person = await personWithOldMail("old-mail-waits");

  await person.listFolder();
  await person.syncAccount();
  await person.syncAccount();

  expect(person.asked).toHaveBeenCalledOnce();
  expect(textJobs(person.jobs)).toEqual([]);
  expect(await person.withoutText()).toBe(BODY_BATCH_SIZE + 1);
});

it("goes on with old mail once nothing leaves it out and the object started again", async () => {
  const person = await personWithOldMail("old-mail-goes-on");
  await person.listFolder();
  await person.stopSync();
  const { queues } = await person.startSync();
  const waiting: ReaderEvent[] = [];
  queues.body.send = async ({ body }) => void waiting.push(body as ReaderEvent);

  await person.syncAccount();
  const ran = [];
  for (let event = waiting.shift(); event; event = waiting.shift()) {
    ran.push(event);
    await person.run(event);
  }

  expect(ran).toHaveLength(2);
  expect(await person.withoutText()).toBe(0);
});
