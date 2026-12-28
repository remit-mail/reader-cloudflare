import { eml, FakeImapServer } from "@remit/mailbox-service/test-helpers/fake-imap";
import { expect, it } from "vitest";
import { BODY_BATCH_SIZE } from "../../src/api/host-limits";
import { envelopeOf, type QueueEnvelope, type ReaderEvent } from "../../src/queue/routing";
import { personOn } from "../fixtures/person-on-server";
import { folderIn } from "../fixtures/tenant-mail";

it("reads the text of old mail job by job, and goes on after a lost job once the object restarts", async () => {
  const tenantId = "old-mail";
  const server = new FakeImapServer();
  server.addFolder("INBOX");
  const internalDate = new Date("2024-12-07T10:00:00Z");
  for (let n = 0; n <= BODY_BATCH_SIZE; n++) {
    server.deliver("INBOX", eml({ "Message-ID": `<${n}@remit.test>` }), { internalDate });
  }
  const { accountId, deliver, inObject, jobs, startSync, stopSync } = await personOn(
    tenantId,
    server,
  );
  const mailboxId = await inObject(({ mail }) => folderIn(mail, accountId, "INBOX"));
  const run = async (event: ReaderEvent) => {
    const job = envelopeOf({ tenantId, correlationId: "test" }, event) as QueueEnvelope;
    expect(await deliver(job)).toBe("Acked");
  };
  const stamp = () => ({ eventId: crypto.randomUUID(), timestamp: Date.now(), accountId });
  const syncAccount = () => run({ ...stamp(), type: "SYNC_MAILBOXES", explicitRequest: true });
  const takeTextJobs = () =>
    jobs.splice(0).filter(({ event }) => event.type === "SYNC_MESSAGE_BODY");

  await run({ ...stamp(), type: "SYNC_MESSAGES", mailboxId });
  const lost = takeTextJobs();
  expect(lost).toHaveLength(1);
  await syncAccount();
  expect(takeTextJobs()).toEqual([]);

  await stopSync();
  await startSync();
  await syncAccount();
  let ran = 0;
  for (let [job] = takeTextJobs(); job; [job] = takeTextJobs()) {
    expect(await deliver(job)).toBe("Acked");
    ran++;
  }

  expect(ran).toBe(2);
  const mails = await inObject(({ mail }) => mail.message.listAllByMailbox(mailboxId));
  expect(mails.filter(({ bodyStorageKey }) => !bodyStorageKey)).toEqual([]);
});
