import { eml, FakeImapServer } from "@remit/mailbox-service/test-helpers/fake-imap";
import { expect, it } from "vitest";
import type { QueueEnvelope } from "../../src/queue/routing";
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
    /** Has this mail wait for a move to another folder. */
    leave: (uid: number) =>
      inObject(async ({ mail }, { storage }) => {
        const to = await folderIn(mail, accountId, "Keep");
        storage.sql.exec(
          "UPDATE thread_message SET mailbox_id = ? WHERE message_id = (SELECT message_id FROM message WHERE uid = ?)",
          to,
          uid,
        );
        storage.sql.exec("UPDATE message SET status = 'moving' WHERE uid = ?", uid);
      }),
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

it("takes no mail for a delete that the release before left on the queue", async () => {
  const { job, deliver, server, folder } = await personWhoDeletes("folder-delete-old-job");
  const { lastUid: _, ...event } = job.event as Extract<
    QueueEnvelope["event"],
    { type: "MAILBOX_DELETE" }
  >;
  const old = { ...event, requireEmpty: false } as QueueEnvelope["event"];

  expect(await deliver({ ...job, event: old })).toBe("Acked");

  expect(server.uids("Plans")).toEqual([1, 2, 3]);
  expect(await folder()).toEqual({ state: "failed", uids: [1, 2] });
});

it("takes no mail for a delete of the release before while mail is on its way out", async () => {
  const { job, deliver, server, folder, leave } = await personWhoDeletes(
    "folder-delete-on-its-way",
  );
  await leave(1);

  const old = { ...job.event, path: "Plans", requireEmpty: true } as QueueEnvelope["event"];
  expect(await deliver({ ...job, event: old })).toBe("Acked");

  expect(server.uids("Plans")).toEqual([1, 2, 3]);
  expect((await folder()).state).toBe("failed");
});

it("makes and renames the folders of jobs that the release before queued", async () => {
  const server = new FakeImapServer();
  for (const path of ["Plans", "Plans/2026"]) server.addFolder(path);
  const { accountId, api, deliver, inObject, jobOf } = await personOn("earlier-jobs", server);
  const [plans, inside] = await inObject(async ({ mail }) => [
    await folderIn(mail, accountId, "Plans"),
    await folderIn(mail, accountId, "Plans/2026"),
  ]);
  const folders = `/accounts/${accountId}/mailboxes`;
  const created = await api("POST", folders, { namespaceType: "personal", fullPath: "Made" });
  expect(created.status).toBe(200);
  expect((await api("PATCH", `${folders}/${plans}`, { fullPath: "Ideas" })).status).toBe(200);
  const create = jobOf("MAILBOX_CREATE");
  const rename = jobOf("MAILBOX_RENAME");
  const { timestamp } = rename.event as { timestamp: number };
  const earlier = (job: QueueEnvelope, fields: object) =>
    ({ ...job, event: { ...job.event, ...fields } }) as QueueEnvelope;
  await inObject((_, { storage }) => {
    storage.sql.exec(
      "UPDATE mailbox SET sync_status = 'pending', pending_path = 'Ideas/2026', updated_at = ? WHERE mailbox_id = ?",
      timestamp,
      inside,
    );
  });

  const sentAt = (create.event as { timestamp: number }).timestamp + 1;
  await deliver(earlier(create, { path: "Made", timestamp: sentAt }));
  await deliver(earlier(rename, { oldPath: "Plans", newPath: "Ideas" }));

  expect(server.paths().sort()).toEqual(["Ideas", "Ideas/2026", "Made"]);
  const rows = await inObject(({ mail }) => mail.mailbox.listAllByAccount(accountId));
  expect(rows.map(({ fullPath, syncStatus }) => `${fullPath}: ${syncStatus}`).sort()).toEqual([
    "Ideas/2026: synced",
    "Ideas: synced",
    "Made: synced",
  ]);
});
