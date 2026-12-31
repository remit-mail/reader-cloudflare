import { env as testEnv } from "cloudflare:workers";
import { LOST_AFTER_MILLIS } from "@remit/mailbox-service";
import { eml, FakeImapServer } from "@remit/mailbox-service/test-helpers/fake-imap";
import { buildOutboxAttachmentKey } from "@remit/storage-service";
import { expect, it } from "vitest";
import type { Env } from "../../src/env";
import { personOn } from "../fixtures/person-on-server";
import { folderIn, syncFolder } from "../fixtures/tenant-mail";

const env = testEnv as unknown as Env;

/**
 * Someone whose move of "moved" and erase of "erased" lost their jobs. A file that belongs to no
 * draft is stored, and the account is due.
 */
const personWithLostChanges = async (tenantId: string) => {
  const server = new FakeImapServer();
  for (const path of ["INBOX", "Archive"]) server.addFolder(path);
  for (const Subject of ["kept", "moved", "erased"]) {
    server.deliver("INBOX", eml({ Subject, "Message-ID": `<${Subject}@remit.test>` }));
  }
  const person = await personOn(tenantId, server);
  const { accountConfigId, accountId, inObject, jobs } = person;
  await inObject(async (stores) => {
    const { message } = stores.mail;
    const inbox = await folderIn(stores.mail, accountId, "INBOX");
    const archive = await folderIn(stores.mail, accountId, "Archive");
    await syncFolder(stores, server, inbox, accountId, accountConfigId);
    const listed = await message.listAllByMailbox(inbox);
    const idOf = (uid: number) => listed.find((mail) => mail.uid === uid)?.messageId ?? "";
    expect(await message.listIn(idOf(2), inbox, archive)).toBe(true);
    expect(await message.hide(inbox, [idOf(3)])).toHaveLength(1);
  });
  const abandoned = buildOutboxAttachmentKey(accountConfigId, accountId, "draft", "file");
  await env.MAIL.put(abandoned, "file");
  jobs.length = 0;
  server.log.length = 0;
  return {
    ...person,
    server,
    /** What the app shows of each mail, and whether the file is still there. */
    seen: async () => ({
      mails: await inObject((_, { storage }) =>
        storage.sql
          .exec(
            `SELECT uid, full_path AS folder, is_deleted AS hidden, status,
              abandoned_mutation AS notDone
            FROM thread_message JOIN message USING (message_id)
            JOIN mailbox ON mailbox.mailbox_id = thread_message.mailbox_id ORDER BY uid`,
          )
          .toArray(),
      ),
      hasFile: (await env.MAIL.head(abandoned)) !== null,
    }),
  };
};

it.each([
  ["one tick", ["JobsWorker"]],
  ["a tick of each Worker at once", ["AppWorker", "JobsWorker"]],
  ["two ticks of the jobs Worker at once", ["JobsWorker", "JobsWorker"]],
] as const)(
  "%s puts lost changes back and changes nothing on the mail server",
  async (_, ticks) => {
    const person = await personWithLostChanges(`ticks-${ticks.join("-")}`);
    const { accountId, deliver, jobs, seen, server, tick } = person;
    const inbox = { folder: "INBOX", hidden: 0, status: "active" };
    expect(await seen()).toMatchObject({
      mails: [{ uid: 1 }, { uid: 2, folder: "Archive" }, { uid: 3, hidden: 1 }],
      hasFile: true,
    });
    const now = Date.now() + LOST_AFTER_MILLIS + 1_000;

    const results = await Promise.all(ticks.map((tickedBy) => tick(tickedBy, now)));

    for (const result of results) {
      expect(result).toMatchObject({
        scanned: 1,
        enqueued: 1,
        lostChangesFailed: 0,
        sweepFailed: 0,
      });
    }
    expect(jobs.map(({ event }) => event)).toEqual(
      ticks.map(() => expect.objectContaining({ type: "SYNC_MAILBOXES", accountId })),
    );
    const afterTicks = {
      mails: [
        { uid: 1, ...inbox, notDone: "none" },
        { uid: 2, ...inbox, notDone: "move" },
        { uid: 3, ...inbox, notDone: "delete" },
      ],
      hasFile: false,
    };
    expect(await seen()).toEqual(afterTicks);

    // The syncs of two ticks run side by side too, as the sync queue delivers them.
    while (jobs.length > 0) {
      const side = jobs.splice(0).filter(({ event }) => event.type !== "SYNC_MESSAGE_BODY");
      expect(await Promise.all(side.map((job) => deliver(job)))).toEqual(side.map(() => "Acked"));
    }
    expect((await seen()).mails).toMatchObject([1, 2, 3].map((uid) => ({ uid, ...inbox })));
    expect(server.uids("INBOX")).toEqual([1, 2, 3]);
    expect(server.uids("Archive")).toEqual([]);
    expect(server.log.filter((command) => /^(MOVE|STORE|EXPUNGE|APPEND) /.test(command))).toEqual(
      [],
    );
  },
);
