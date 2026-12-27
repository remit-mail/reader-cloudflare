import { ensureAccountConfig } from "@remit/data-ports/account-config";
import { AccountAuthType, ConnectionState } from "@remit/domain-enums";
import { MessageSyncService, SyncWarningService } from "@remit/mailbox-service";
import type { FakeImapServer } from "@remit/mailbox-service/test-helpers/fake-imap";
import type { StorageService } from "@remit/storage-service";
import type { TenantRepositories } from "../../src/mail/memory-mailbox-lock";
import type { TenantMail } from "../../src/mail/tenant-mail";

export interface TenantStores {
  readonly mail: TenantRepositories;
  readonly storage: StorageService;
}

export const storesOf = (object: TenantMail): TenantStores => object as unknown as TenantStores;

/** The id of a new account on a mail server that no test reaches. */
export const accountIn = async (
  { account, accountConfig }: TenantRepositories,
  accountConfigId: string,
  id?: string,
): Promise<string> => {
  await ensureAccountConfig(accountConfig, accountConfigId);
  const { accountId } = await account.create({
    ...(id && { accountId: id }),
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
  return accountId;
};

export const folderIn = async (
  { mailbox }: TenantRepositories,
  accountId: string,
  fullPath: string,
): Promise<string> => {
  const created = await mailbox.create({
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

const silent = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

export const syncFolder = (
  { mail, storage }: TenantStores,
  server: FakeImapServer,
  mailboxId: string,
  accountId: string,
  accountConfigId: string,
) =>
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
    async () => {},
    silent,
    mail.flagPush,
    mail.messageFlag,
  ).syncMessages(mailboxId, accountId, accountConfigId, async () => {});
