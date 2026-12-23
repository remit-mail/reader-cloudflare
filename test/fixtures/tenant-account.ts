import { ensureAccountConfig } from "@remit/data-ports/account-config";
import { AccountAuthType, ConnectionState } from "@remit/domain-enums";
import type { TenantRepositories } from "../../src/mail/memory-mailbox-lock";

export const seedAccount = async (
  mail: TenantRepositories,
  accountConfigId: string,
): Promise<string> => {
  await ensureAccountConfig(mail.accountConfig, accountConfigId);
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
  return accountId;
};
