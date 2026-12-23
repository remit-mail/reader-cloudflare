import { runInDurableObject } from "cloudflare:test";
import { env as testEnv } from "cloudflare:workers";
import { deriveAccountConfigId } from "@remit/data-ports/id";
import { ConfigImportRefKind, ConfigImportState, OutboxMessageStatus } from "@remit/domain-enums";
import type { SqliteRepositories, SqliteStores } from "@remit/drizzle-service";
import type { Env } from "../../src/env";
import type { TenantMail } from "../../src/mail/tenant-mail";

const env = testEnv as unknown as Env;

interface Internals {
  readonly mail: SqliteRepositories;
  readonly stores: SqliteStores;
}

interface Mailbox {
  readonly accountId: string;
  readonly mailboxId: string;
}

export const person = (tenantId: string) => {
  const stub = env.TENANT_MAIL.get(env.TENANT_MAIL.idFromName(tenantId));
  const accountConfigId = deriveAccountConfigId(tenantId);
  const inObject = <T>(
    run: (
      object: TenantMail & Internals,
      storage: DurableObjectStorage,
      state: DurableObjectState,
    ) => Promise<T>,
  ): Promise<T> =>
    runInDurableObject(stub, (object: TenantMail, state) =>
      run(object as unknown as TenantMail & Internals, state.storage, state),
    );

  return {
    tenantId,
    accountConfigId,
    inObject,
    /** On the list of people who have a mail database. */
    enrol: () =>
      env.DB.batch([
        env.DB.prepare(
          "INSERT INTO tenant_key (tenant_id, key_version, wrapped_key, iv) VALUES (?, 1, x'00', x'00')",
        ).bind(tenantId),
        env.DB.prepare(
          "INSERT INTO tenant_account_config (account_config_id, tenant_id) VALUES (?, ?)",
        ).bind(accountConfigId, tenantId),
      ]),

    addFolderSetting: (mailboxId: string) =>
      inObject(({ mail }) =>
        mail.accountSetting.upsert({
          accountConfigId,
          name: `MailboxDisplayName#${mailboxId}`,
          value: { kind: "String", value: "Projects" },
        }),
      ),

    addMailIn: (mailboxId: string) =>
      inObject(async (_, { sql }) => {
        sql.exec(
          `INSERT INTO message (message_id, mailbox_id, uid, sequence_number, rfc822_size, internal_date,
            envelope_id, root_body_part_id, created_at, updated_at) VALUES (?, ?, 1, 1, 1, 1, '', '', 1, 1)`,
          crypto.randomUUID(),
          mailboxId,
        );
      }),

    addImport: (entry: { accountId: string; email: string }) =>
      inObject(({ mail }) =>
        mail.configImport.create({
          accountConfigId,
          schemaVersion: 1,
          state: ConfigImportState.Complete,
          document: { accounts: [entry] },
          unresolvedRefs: [],
        }),
      ),

    /** A mailbox with an invitation in its outbox and every setting that names it. */
    addMailbox: (tag: string): Promise<Mailbox> =>
      inObject(async ({ mail }, { sql }) => {
        const { accountId } = await mail.account.create({
          accountConfigId,
          username: `${tag}@example.com`,
          email: `${tag}@example.com`,
          authType: "oauthMicrosoft",
          syncedServices: ["Mail"],
          grantedScopes: [`https://example.com/${tag}`],
          passwordHash: `${tag}-password`,
          oauthRefreshTokenHash: `${tag}-token`,
          oauthTokenUpdatedAt: 1,
          imapHost: `imap.${tag}.example.com`,
          imapPort: 993,
          imapTls: true,
          imapStartTls: false,
          smtpEnabled: true,
          smtpHost: `smtp.${tag}.example.com`,
          smtpUsername: `${tag}-smtp`,
          smtpPasswordHash: `${tag}-smtp-password`,
          isActive: true,
          connectionState: "authenticated",
          lastError: `${tag} was refused`,
        });
        const created = await mail.mailbox.create({
          accountId,
          namespacePrefix: "",
          hierarchyDelimiter: "/",
          fullPath: "INBOX",
          uidValidity: 1,
          uidNext: 2,
          highestModseq: "0",
          messageCount: 1,
          unseenCount: 0,
          deletedCount: 0,
          totalSize: 0,
          lastSyncUid: 0,
          highWaterMarkUid: 0,
          lastMessageSyncAt: 0,
          statusRefused: false,
        });
        if (created.outcome !== "Created") throw new Error("the folder already exists");
        const { mailboxId } = created.mailbox;
        for (const [name, value] of [
          [`AccountSignaturePlainText#${accountId}`, tag],
          [`AccountDisplayName#${accountId}`, tag],
          [`FolderRoleAppointment#${accountId}#Sent`, tag],
          [`MailboxDisplayName#${mailboxId}`, tag],
          ["DefaultInvitationSenderAccountId", accountId],
        ] as const) {
          await mail.accountSetting.upsert({
            accountConfigId,
            name,
            value: { kind: "String", value },
          });
        }
        await mail.configImport.create({
          accountConfigId,
          schemaVersion: 1,
          state: ConfigImportState.Pending,
          document: { accounts: [{ accountId, email: `${tag}@example.com`, isActive: true }] },
          unresolvedRefs: [
            {
              kind: ConfigImportRefKind.FolderRole,
              accountId,
              folderPath: tag,
              target: "Sent",
              mailboxId: "None",
            },
          ],
        });
        await mail.outboxMessage.create(
          {
            accountConfigId,
            accountId,
            fromAddress: `${tag}@example.com`,
            toAddresses: [`${tag}@example.com`],
            messageIdValue: `<${crypto.randomUUID()}@example.com>`,
            status: OutboxMessageStatus.queued,
          },
          {
            calendarObjectId: crypto.randomUUID(),
            recipient: `${tag}@example.com`,
            method: "Request",
            sequence: 0,
            icalData: tag,
          },
        );
        sql.exec(
          "INSERT INTO mailbox_special_use_entry (mailbox_special_use_id, mailbox_id, special_use) VALUES (?, ?, 'Sent')",
          crypto.randomUUID(),
          mailboxId,
        );
        sql.exec(
          "INSERT INTO mailbox_attribute_entry (mailbox_attribute_id, mailbox_id, attribute_name) VALUES (?, ?, '\\\\HasChildren')",
          crypto.randomUUID(),
          mailboxId,
        );
        sql.exec(
          "INSERT INTO mailbox_flag (mailbox_flag_id, mailbox_id, flag_name, is_permanent) VALUES (?, ?, 'flag', 1)",
          crypto.randomUUID(),
          mailboxId,
        );
        return { accountId, mailboxId };
      }),

    /** What was left of a mailbox that an earlier version removed, once its mail was gone. */
    removedEarlier: ({ accountId, mailboxId }: Mailbox) =>
      inObject(async ({ mail }, { sql }) => {
        await mail.account.update(accountId, { deletedAt: Date.now() + 1, isActive: false });
        sql.exec("DELETE FROM mailbox WHERE mailbox_id = ?", mailboxId);
        sql.exec("DELETE FROM outbox_message WHERE account_id = ?", accountId);
      }),
  };
};
