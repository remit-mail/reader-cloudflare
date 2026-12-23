import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { AccountAuthType, ConnectionState } from "@remit/domain-enums";
import { MessageSyncService, SyncWarningService } from "@remit/mailbox-service";
import { eml, FakeImapServer } from "@remit/mailbox-service/test-helpers/fake-imap";
import type { StorageService } from "@remit/storage-service";
import { expect, it } from "vitest";
import type { Env } from "../../src/env";
import type { TenantRepositories } from "../../src/mail/memory-mailbox-lock";
import type { TenantMail } from "../../src/mail/tenant-mail";

const { TENANT_MAIL } = env as unknown as Env;

const DATE = "Mon, 07 Dec 2026 10:00:00 +0000";
// Without a Message-ID.
const RAW = eml({ Date: DATE });

const silent = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

it("knows a mail that an older release stored by its body in R2, after another app moved it", async () => {
  const stub = TENANT_MAIL.get(TENANT_MAIL.idFromName("folder-sync"));
  await runInDurableObject(stub, async (object: TenantMail, { storage: sqlite }) => {
    const { mail, storage } = object as unknown as {
      mail: TenantRepositories;
      storage: StorageService;
    };
    const { accountConfigId } = await mail.accountConfig.create({ userId: "user", name: "Me" });
    const { accountId } = await mail.account.create({
      accountConfigId,
      username: "me@example.test",
      email: "me@example.test",
      authType: AccountAuthType.Password,
      passwordHash: "{}",
      imapHost: "imap.example.test",
      imapPort: 993,
      imapTls: true,
      imapStartTls: false,
      isActive: true,
      connectionState: ConnectionState.Authenticated,
    });
    const folder = async (fullPath: string) => {
      const created = await mail.mailbox.create({
        accountId,
        namespacePrefix: "",
        hierarchyDelimiter: "/",
        fullPath,
        uidValidity: 7,
        uidNext: 1,
        highestModseq: "0",
        messageCount: 0,
        unseenCount: 0,
        deletedCount: 0,
        totalSize: 0,
        lastSyncUid: 0,
        highWaterMarkUid: 0,
        lastMessageSyncAt: 0,
        statusRefused: false,
      });
      if (created.outcome !== "Created") throw new Error(`${fullPath} already exists`);
      return created.mailbox.mailboxId;
    };
    const sync = (mailboxId: string) =>
      new MessageSyncService(
        server.connection(),
        mail.mailbox,
        mail.mailboxSpecialUse,
        mail.message,
        mail.envelope,
        mail.address,
        mail.threadMessage,
        new SyncWarningService(mail.syncWarning),
        storage,
        silent,
        mail.flagPush,
        mail.messageFlag,
      ).syncMessages(mailboxId, accountId, accountConfigId, async () => {});
    const rows = () =>
      sqlite.sql.exec("SELECT message_id, mailbox_id, uid, content_hash FROM message").toArray();
    const server = new FakeImapServer();
    server.addFolder("INBOX");
    server.addFolder("Archive");
    const inbox = await folder("INBOX");
    const archive = await folder("Archive");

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
