import { RefusedForNowError } from "@remit/mailbox-service";
import { eml, FakeImapServer } from "@remit/mailbox-service/test-helpers/fake-imap";
import { expect, it } from "vitest";
import { attemptsOn, type QueueEnvelope } from "../../src/queue/routing";
import { personOn } from "../fixtures/person-on-server";
import { folderIn, syncFolder } from "../fixtures/tenant-mail";

it("holds back a job that the mail server refuses for now, and then it has all its tries", async () => {
  const server = new FakeImapServer();
  server.addFolder("INBOX");
  const uid = server.deliver("INBOX", eml({ Subject: "one", "Message-ID": "<one@remit.test>" }));
  let refuses = false;
  const person = await personOn("refused-for-now", server, () => {
    if (refuses) throw new RefusedForNowError("used too much");
    return server.connection();
  });
  const { accountConfigId, accountId, api, deliver, delays, inObject, jobOf, jobs } = person;
  const messageId = await inObject(async (stores) => {
    const mailboxId = await folderIn(stores.mail, accountId, "INBOX");
    await syncFolder(stores, server, mailboxId, accountId, accountConfigId);
    return (await stores.mail.message.listAllByMailbox(mailboxId))[0]?.messageId;
  });
  expect((await api("PATCH", `/messages/${messageId}/flags`, { isRead: true })).ok).toBe(true);
  const job = jobOf("FLAG_PUSH");
  jobs.length = 0;
  delays.length = 0;

  refuses = true;
  expect(await deliver(job, attemptsOn("mutation"))).toBe("Acked");
  expect(jobs).toEqual([{ ...job, event: { ...job.event, triedBefore: true } }]);
  expect(delays).toEqual([15 * 60]);
  expect(server.flagsOf("INBOX", uid)).not.toContain("\\Seen");

  refuses = false;
  expect(await deliver(jobs[0] as QueueEnvelope)).toBe("Acked");
  expect(server.flagsOf("INBOX", uid)).toContain("\\Seen");
  expect(jobs).toHaveLength(1);
});
