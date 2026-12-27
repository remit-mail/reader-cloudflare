import { env as testEnv } from "cloudflare:workers";
import { expect, it } from "vitest";
import type { MailEnv } from "../../src/env";
import { queueProducer } from "../../src/queue/producer";
import type { QueueEnvelope, ReaderEvent } from "../../src/queue/routing";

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
