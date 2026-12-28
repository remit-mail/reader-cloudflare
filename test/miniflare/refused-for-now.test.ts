import { RefusedForNowError } from "@remit/mailbox-service";
import { eml, FakeImapServer } from "@remit/mailbox-service/test-helpers/fake-imap";
import { expect, it } from "vitest";
import { attemptsOn, type QueueEnvelope } from "../../src/queue/routing";
import { personOn } from "../fixtures/person-on-server";
import { folderIn, syncFolder } from "../fixtures/tenant-mail";

it("holds back a job that the mail server refuses for now, and then it has all its tries", async () => {
  const server = new FakeImapServer();
  server.addFolder("INBOX");
  server.addFolder("Archive");
  server.deliver("INBOX", eml({ Subject: "one", "Message-ID": "<one@remit.test>" }));
  let refuses = false;
  const person = await personOn("refused-for-now", server, () => {
    if (refuses) throw new RefusedForNowError("used too much");
    return server.connection();
  });
  const { accountConfigId, accountId, api, deliver, delays, inObject, jobOf, jobs } = person;
  const move = await inObject(async (stores) => {
    const inbox = await folderIn(stores.mail, accountId, "INBOX");
    const archive = await folderIn(stores.mail, accountId, "Archive");
    await syncFolder(stores, server, inbox, accountId, accountConfigId);
    const [mail] = await stores.mail.message.listAllByMailbox(inbox);
    return { messageIds: [mail?.messageId], destinationMailboxId: archive };
  });
  expect((await api("POST", "/messages/move", move)).ok).toBe(true);
  const job = jobOf("MOVE_MAIL");
  jobs.length = 0;
  delays.length = 0;

  refuses = true;
  expect(await deliver(job, attemptsOn("mutation"))).toBe("Acked");
  expect(jobs).toEqual([job]);
  expect(delays).toEqual([15 * 60]);
  expect(server.uids("INBOX")).toHaveLength(1);

  refuses = false;
  expect(await deliver(jobs[0] as QueueEnvelope)).toBe("Acked");
  expect(server.uids("INBOX")).toHaveLength(0);
  expect(server.uids("Archive")).toHaveLength(1);
  // The move also has both folders read.
  expect(jobs.filter(({ event }) => event.type === "MOVE_MAIL")).toEqual([job]);
});
