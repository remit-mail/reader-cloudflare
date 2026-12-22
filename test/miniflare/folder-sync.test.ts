import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { AccountAuthType, ConnectionState } from "@remit/domain-enums";
import {
  type IImapConnection,
  MessageSyncService,
  SyncWarningService,
} from "@remit/mailbox-service";
import type { StorageService } from "@remit/storage-service";
import { expect, it } from "vitest";
import type { Env } from "../../src/env";
import type { TenantRepositories } from "../../src/mail/memory-mailbox-lock";
import type { TenantMail } from "../../src/mail/tenant-mail";

const { TENANT_MAIL } = env as unknown as Env;

const DATE = "Mon, 07 Dec 2026 10:00:00 +0000";
const RAW = Buffer.from(
  `Date: ${DATE}\r\nFrom: sender@example.test\r\nSubject: edition\r\n\r\nbody\r\n`,
);

const silent = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

// A mail server that holds one mail, without a Message-ID.
const serverWith = (mail: { folder: string; uid: number }) => {
  const downloads: number[] = [];
  let open = "";
  const uids = () => (open === mail.folder ? [mail.uid] : []);
  const connection = {
    openBox: async (path: string) => {
      open = path;
      return { uidvalidity: 7 };
    },
    getMailboxStatus: async () => ({
      messages: 1,
      unseen: 1,
      deletedCount: 0,
      uidNext: 10,
      highestModseq: "0",
    }),
    supportsCondstore: () => false,
    search: async () => uids(),
    fetchMessages: async () =>
      uids().map((uid) => ({
        uid,
        seq: 1,
        flags: [],
        internalDate: new Date(DATE),
        size: RAW.byteLength,
        envelope: {
          date: DATE,
          subject: "edition",
          from: [{ mailbox: "sender", host: "example.test" }],
        },
      })),
    fetchMessageBody: async (uid: number) => {
      downloads.push(uid);
      return RAW;
    },
  } as unknown as IImapConnection;
  return { connection, downloads };
};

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
    const sync = (connection: IImapConnection, mailboxId: string) =>
      new MessageSyncService(
        connection,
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
      ).syncMessages(mailboxId, accountId, accountConfigId);
    const rows = () =>
      sqlite.sql.exec("SELECT message_id, mailbox_id, uid, content_hash FROM message").toArray();
    const inbox = await folder("INBOX");
    const archive = await folder("Archive");

    const before = serverWith({ folder: "INBOX", uid: 3 });
    const { syncedMessageIds } = await sync(before.connection, inbox);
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
    expect(before.downloads).toEqual([]);

    const after = serverWith({ folder: "Archive", uid: 9 });
    await sync(after.connection, archive);

    expect(rows()).toEqual([
      {
        message_id: messageId,
        mailbox_id: archive,
        uid: 9,
        content_hash: expect.stringMatching(/^sha256:/),
      },
    ]);
    expect(after.downloads).toEqual([9]);
  });
});
