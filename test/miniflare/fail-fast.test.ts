import { LOST_AFTER_MILLIS, RefusedForNowError } from "@remit/mailbox-service";
import { eml, FakeImapServer } from "@remit/mailbox-service/test-helpers/fake-imap";
import { expect, it } from "vitest";
import migrations from "../../migrations/mail/migrations";
import { envelopeOf } from "../../src/queue/routing";
import { personOn } from "../fixtures/person-on-server";
import { folderIn, syncFolder } from "../fixtures/tenant-mail";

/** Someone who moved a mail to Archive and marked it as read, before a job has run. */
const personWhoMoves = async (tenantId: string) => {
  const server = new FakeImapServer();
  server.addFolder("INBOX");
  server.addFolder("Archive");
  server.deliver("INBOX", eml({ Subject: "one", "Message-ID": "<one@remit.test>" }));
  const refusal: { error?: Error } = {};
  const person = await personOn(tenantId, server, () => {
    if (refusal.error) throw refusal.error;
    return server.connection();
  });
  const { accountConfigId, accountId, api, inObject, jobs } = person;
  const { inbox, archive, messageId } = await inObject(async (stores) => {
    const inbox = await folderIn(stores.mail, accountId, "INBOX");
    const archive = await folderIn(stores.mail, accountId, "Archive");
    await syncFolder(stores, server, inbox, accountId, accountConfigId);
    const [mail] = await stores.mail.message.listAllByMailbox(inbox);
    return { inbox, archive, messageId: mail?.messageId ?? "" };
  });
  const messageIds = [messageId];
  const move = { messageIds, destinationMailboxId: archive };
  expect((await api("POST", "/messages/move", move)).ok).toBe(true);
  expect((await api("POST", "/messages/flags", { messageIds, isRead: true })).ok).toBe(true);
  const listed = () =>
    inObject((_, { storage }) =>
      storage.sql
        .exec(
          `SELECT thread_message.mailbox_id AS folder, is_read AS isRead, abandoned_mutation AS notDone
          FROM thread_message JOIN message USING (message_id)`,
        )
        .toArray(),
    );
  expect(await listed()).toEqual([{ folder: archive, isRead: 1, notDone: "none" }]);
  return {
    ...person,
    server,
    refusal,
    listed,
    changes: jobs.filter(({ event }) => ["MOVE_MAIL", "FLAG_PUSH"].includes(event.type)),
    asTheServerHasIt: [{ folder: inbox, isRead: 0, notDone: "move" }],
  };
};

it.each([
  ["that the mail server refuses for now", 1],
  ["whose job was cut off", 2],
] as const)("ends a change %s at once, and nothing makes it later", async (_, attempt) => {
  const { asTheServerHasIt, changes, deliver, jobs, listed, refusal, server } =
    await personWhoMoves(`fail-fast-${attempt}`);
  if (attempt === 1) refusal.error = new RefusedForNowError("used too much");
  expect(changes).toHaveLength(2);
  jobs.length = 0;

  for (const job of changes) expect(await deliver(job, attempt)).toBe("Acked");

  expect(await listed()).toEqual(asTheServerHasIt);
  expect(jobs.filter(({ event }) => !event.type.startsWith("SYNC_"))).toEqual([]);
  delete refusal.error;
  for (const job of changes) expect(await deliver(job)).toBe("Acked");
  expect(server.uids("INBOX")).toHaveLength(1);
  expect(await listed()).toEqual(asTheServerHasIt);
});

it("starts the next page of a bulk change once every change before it is done", async () => {
  const { accountConfigId, accountId, changes, deliver, jobs, tenantId } =
    await personWhoMoves("next-page");
  const page = { type: "OrganizeJob", accountConfigId, organizeJobId: "job" } as const;
  const next = envelopeOf(
    { tenantId, correlationId: "test" },
    { type: "ORGANIZE_NEXT", accountId, eventId: "next", timestamp: Date.now(), job: page },
  );
  /** What a delivery of the next page leaves on the queues. */
  const afterNext = async () => {
    jobs.length = 0;
    expect(await deliver(next)).toBe("Acked");
    return jobs.map(({ event }) => event);
  };

  expect(changes).toHaveLength(2);
  for (const change of changes) {
    expect(await afterNext()).toEqual([next.event]);
    expect(await deliver(change)).toBe("Acked");
  }
  expect(await afterNext()).toEqual([page]);
});

it.each(["JobsWorker", "AppWorker"] as const)(
  "ends a bulk change whose next page waits for more than an hour: %s",
  async (place) => {
    const { accountConfigId, accountId, api, deliver, tenantId } = await personWhoMoves(
      `lost-page-${place}`,
    );
    const organize = `/accounts/${accountId}/organize`;
    const { organizeJobId } = await (
      await api("POST", organize, {
        matchOperator: "And",
        literalClauses: [{ field: "Subject", value: "one" }],
        actionLabelId: "\\Seen",
        actionMailboxId: "None",
      })
    ).json<{ organizeJobId: string }>();
    const next = envelopeOf(
      { tenantId, correlationId: "test" },
      {
        type: "ORGANIZE_NEXT",
        accountId,
        eventId: "next",
        timestamp: Date.now() - LOST_AFTER_MILLIS - 1,
        job: { type: "OrganizeJob", accountConfigId, organizeJobId },
      },
    );

    expect(await deliver(next)).toBe("Retried");
    expect(await deliver(next, 1, "dlq", place)).toBe("Acked");

    const job = await api("GET", `${organize}/${organizeJobId}`);
    expect(await job.json()).toMatchObject({ state: "Failed" });
  },
);

it("ends what waits when this release arrives, and its jobs then do nothing", async () => {
  const { accountId, api, asTheServerHasIt, changes, deliver, inObject, jobOf, listed, server } =
    await personWhoMoves("release");
  const folder = { namespaceType: "personal", fullPath: "Made" };
  expect((await api("POST", `/accounts/${accountId}/mailboxes`, folder)).ok).toBe(true);

  await inObject((_, { storage }) => {
    storage.sql.exec(migrations.migrations["20261228104557_end_changes_that_wait"] ?? "");
  });

  for (const job of [...changes, jobOf("MAILBOX_CREATE")]) expect(await deliver(job)).toBe("Acked");
  expect(await listed()).toEqual(asTheServerHasIt);
  expect(server.uids("INBOX")).toHaveLength(1);
  expect(server.paths().sort()).toEqual(["Archive", "INBOX"]);
  const folders = await inObject(({ mail }) => mail.mailbox.listAllByAccount(accountId));
  expect(folders.find(({ fullPath }) => fullPath === "Made")?.syncStatus).toBe("failed");
});
