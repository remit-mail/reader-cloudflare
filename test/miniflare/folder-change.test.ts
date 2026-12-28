import { eml, FakeImapServer } from "@remit/mailbox-service/test-helpers/fake-imap";
import { expect, it } from "vitest";
import { personOn } from "../fixtures/person-on-server";
import { folderIn, syncFolder } from "../fixtures/tenant-mail";

/** Someone who deletes the folder "Plans" with the mails 1 and 2 for good, just before 3 arrives. */
const personWhoDeletes = async (tenantId: string) => {
  const server = new FakeImapServer();
  server.addFolder("Plans");
  const arrive = (subject: string) =>
    server.deliver("Plans", eml({ Subject: subject, "Message-ID": `<${subject}@remit.test>` }));
  arrive("one");
  arrive("two");
  const { accountConfigId, accountId, api, deliver, inObject, jobOf } = await personOn(
    tenantId,
    server,
  );
  const mailboxId = await inObject(async (stores) => {
    const id = await folderIn(stores.mail, accountId, "Plans");
    await syncFolder(stores, server, id, accountId, accountConfigId);
    return id;
  });

  const path = `/accounts/${accountId}/mailboxes/${mailboxId}?permanent=true&confirmation=2`;
  expect((await api("DELETE", path)).status).toBe(204);
  arrive("three");
  return {
    job: jobOf("MAILBOX_DELETE"),
    deliver,
    server,
    /** The state of the folder, and the mail that Remit lists in it. */
    folder: () =>
      inObject(async ({ mail }) => ({
        state: (await mail.mailbox.get(accountId, mailboxId)).syncStatus,
        uids: (await mail.message.listAllByMailbox(mailboxId)).map(({ uid }) => uid).sort(),
      })),
  };
};

it("keeps a folder with only the mail that arrived after its delete", async () => {
  const { job, deliver, server, folder } = await personWhoDeletes("folder-delete");

  // A queue can deliver a job twice.
  for (const attempt of [1, 2]) expect(await deliver(job, attempt)).toBe("Acked");

  expect(server.uids("Plans")).toEqual([3]);
  expect(await folder()).toEqual({ state: "synced", uids: [] });
});
