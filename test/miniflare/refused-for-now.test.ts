import { RefusedForNowError } from "@remit/mailbox-service";
import { eml, FakeImapServer } from "@remit/mailbox-service/test-helpers/fake-imap";
import { expect, it } from "vitest";
import { attemptsOn, type QueueEnvelope } from "../../src/queue/routing";
import { personOn } from "../fixtures/person-on-server";
import { folderIn, syncFolder } from "../fixtures/tenant-mail";

it.each(["FLAG_PUSH", "MOVE_MAIL", "ERASE_MAIL"] as const)(
  "%s: waits when the mail server refuses for now, and then has all its tries",
  async (type) => {
    const server = new FakeImapServer();
    server.addFolder("INBOX");
    server.addFolder("Trash");
    const mail = (name: string) => eml({ Subject: name, "Message-ID": `<${name}@remit.test>` });
    const uid = server.deliver("INBOX", mail("one"));
    server.deliver("Trash", mail("other"));
    let refuses = false;
    const person = await personOn(`refused-for-now-${type.toLowerCase()}`, server, () => {
      if (refuses) throw new RefusedForNowError("used too much");
      return server.connection();
    });
    const { accountConfigId, accountId, api, deliver, delays, inObject, jobOf, jobs } = person;
    const messageId = await inObject(async (stores) => {
      const inbox = await folderIn(stores.mail, accountId, "INBOX");
      const trash = await folderIn(stores.mail, accountId, "Trash");
      await stores.mail.mailboxSpecialUse.create(trash, "Trash");
      for (const folder of [inbox, trash]) {
        await syncFolder(stores, server, folder, accountId, accountConfigId);
      }
      return (await stores.mail.message.listAllByMailbox(inbox))[0]?.messageId;
    });
    const ask = {
      FLAG_PUSH: () => api("PATCH", `/messages/${messageId}/flags`, { isRead: true }),
      MOVE_MAIL: () => api("POST", "/messages/delete", { messageIds: [messageId] }),
      ERASE_MAIL: async () => {
        const { confirmation } = await (await api("GET", `/accounts/${accountId}/trash`)).json();
        const query = new URLSearchParams({ confirmation });
        return api("POST", `/accounts/${accountId}/trash/empty?${query}`);
      },
    };
    const onServer = () => ({
      isRead: server.flagsOf("INBOX", uid)?.includes("\\Seen") ?? false,
      inbox: server.uids("INBOX").length,
      trash: server.uids("Trash").length,
    });
    const before = { isRead: false, inbox: 1, trash: 1 };
    const after = {
      FLAG_PUSH: { ...before, isRead: true },
      MOVE_MAIL: { ...before, inbox: 0, trash: 2 },
      ERASE_MAIL: { ...before, trash: 0 },
    };
    expect((await ask[type]()).ok).toBe(true);
    const job = jobOf(type);
    jobs.length = 0;
    delays.length = 0;

    refuses = true;
    expect(await deliver(job, attemptsOn("mutation"))).toBe("Acked");
    expect(jobs).toEqual([job]);
    expect(delays).toEqual([15 * 60]);
    expect(onServer()).toEqual(before);

    refuses = false;
    expect(await deliver(jobs[0] as QueueEnvelope)).toBe("Acked");
    expect(onServer()).toEqual(after[type]);
    expect(jobs.filter(({ event }) => event.type === type)).toHaveLength(1);
  },
);
