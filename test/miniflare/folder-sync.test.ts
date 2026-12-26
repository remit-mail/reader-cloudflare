import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { eml, FakeImapServer } from "@remit/mailbox-service/test-helpers/fake-imap";
import { expect, it } from "vitest";
import type { Env } from "../../src/env";
import type { TenantMail } from "../../src/mail/tenant-mail";
import { accountIn, folderIn, storesOf, syncFolder } from "../fixtures/tenant-mail";

const { TENANT_MAIL } = env as unknown as Env;

const DATE = "Mon, 07 Dec 2026 10:00:00 +0000";
// Without a Message-ID.
const RAW = eml({ Date: DATE });

it("knows a mail that an older release stored by its body in R2, after another app moved it", async () => {
  const stub = TENANT_MAIL.get(TENANT_MAIL.idFromName("folder-sync"));
  await runInDurableObject(stub, async (object: TenantMail, { storage: sqlite }) => {
    const stores = storesOf(object);
    const { mail, storage } = stores;
    const { accountConfigId } = await mail.accountConfig.create({ userId: "user", name: "Me" });
    const accountId = await accountIn(mail, accountConfigId);
    const sync = (mailboxId: string) =>
      syncFolder(stores, server, mailboxId, accountId, accountConfigId);
    const rows = () =>
      sqlite.sql.exec("SELECT message_id, mailbox_id, uid, content_hash FROM message").toArray();
    const server = new FakeImapServer();
    server.addFolder("INBOX");
    server.addFolder("Archive");
    const inbox = await folderIn(mail, accountId, "INBOX");
    const archive = await folderIn(mail, accountId, "Archive");

    server.deliver("INBOX", RAW, { uid: 3, internalDate: new Date(DATE) });
    const { syncedMessageIds } = await sync(inbox);
    const [messageId = ""] = syncedMessageIds;
    const { uri } = await storage.storeMessageBody({
      accountConfigId,
      accountId,
      messageId,
      content: RAW,
    });
    await mail.message.update(messageId, { bodyStorageKey: uri });
    expect(rows()).toEqual([
      { message_id: messageId, mailbox_id: inbox, uid: 3, content_hash: null },
    ]);
    expect(server.commands("BODY")).toEqual([]);

    server.expunge("INBOX", 3);
    server.deliver("Archive", RAW, { uid: 9, internalDate: new Date(DATE) });
    await sync(archive);

    expect(rows()).toEqual([
      {
        message_id: messageId,
        mailbox_id: archive,
        uid: 9,
        content_hash: expect.stringMatching(/^sha256:/),
      },
    ]);
    expect(server.commands("BODY")).toEqual(["BODY Archive 9"]);
  });
});
