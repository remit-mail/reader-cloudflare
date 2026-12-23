import { type D1Migration, evictDurableObject, runInDurableObject } from "cloudflare:test";
import { env as testEnv } from "cloudflare:workers";
import { deriveAccountConfigId } from "@remit/data-ports/id";
import { ConfigImportRefKind, ConfigImportState, OutboxMessageStatus } from "@remit/domain-enums";
import type { SearchIndex, SqliteRepositories } from "@remit/drizzle-service";
import { drizzle } from "drizzle-orm/durable-sqlite";
import { expect, vi } from "vitest";
import migrations from "../../migrations/mail/migrations";
import { migrateDurableObject } from "../../src/db/durable-migrate";
import type { Env } from "../../src/env";
import type { TenantMail } from "../../src/mail/tenant-mail";
import { envelopeOf, type QueueEnvelope, type ReaderEvent } from "../../src/queue/routing";

const env = testEnv as unknown as Env;

const { TEST_MIGRATIONS } = testEnv as unknown as { TEST_MIGRATIONS: D1Migration[] };

const MAIL_CLEAN_UP = "20261223133812_drop_rows_without_owner";

export const cleanUpStatements = {
  app: TEST_MIGRATIONS.find(({ name }) => name.includes("empty_removed_mailboxes"))?.queries ?? [],
  mail: migrations.migrations[MAIL_CLEAN_UP].split("--> statement-breakpoint"),
};

const olderRelease = {
  migrations: Object.fromEntries(
    Object.entries(migrations.migrations).filter(([name]) => name < MAIL_CLEAN_UP),
  ),
};

interface Internals {
  env: Env;
  readonly mail: SqliteRepositories;
  readonly searchIndex: SearchIndex;
}

interface Mailbox {
  readonly accountId: string;
  readonly mailboxId: string;
}

const textOf = (value: unknown): unknown =>
  value instanceof ArrayBuffer ? new TextDecoder("latin1").decode(value) : value;

const dumpOf = (table: string, rows: readonly Record<string, unknown>[]): string[] =>
  rows.map((row) => `${table} ${JSON.stringify(row, (_, value) => textOf(value))}`);

// The blocks of the search index keep the words of any deleted mail until SQLite
// merges them. No search finds them, so they are left out.
const TABLES = `SELECT name FROM sqlite_master WHERE type = 'table'
  AND name NOT GLOB '_cf*' AND name NOT GLOB 'sqlite*' AND name NOT GLOB '*_migrations'
  AND name <> 'thread_message_fts_data' ORDER BY name`;

export const person = (tenantId: string) => {
  const stub = env.TENANT_MAIL.get(env.TENANT_MAIL.idFromName(tenantId));
  const accountConfigId = deriveAccountConfigId(tenantId);
  const sent: QueueEnvelope[] = [];
  const inObject = <T>(
    run: (object: TenantMail & Internals, storage: DurableObjectStorage) => Promise<T>,
  ): Promise<T> =>
    runInDurableObject(stub, (object: TenantMail, { storage }) =>
      run(object as unknown as TenantMail & Internals, storage),
    );

  const everything = (): Promise<string[]> =>
    inObject(async (_, { sql }) => {
      const app = await env.DB.prepare(TABLES).all<{ name: string }>();
      const rows: string[] = [];
      for (const { name } of app.results) {
        rows.push(...dumpOf(name, (await env.DB.prepare(`SELECT * FROM "${name}"`).all()).results));
      }
      for (const { name } of sql.exec<{ name: string }>(TABLES).toArray()) {
        rows.push(...dumpOf(name, sql.exec(`SELECT * FROM "${name}"`).toArray()));
      }
      const { objects } = await env.MAIL.list();
      return [...rows, ...objects.map(({ key }) => `r2 ${key}`)];
    });

  return {
    accountConfigId,
    tenantId,
    inObject,
    leftOf: async (...marks: string[]) =>
      (await everything()).filter((row) => marks.some((mark) => row.includes(mark))),

    enrol: () =>
      env.DB.prepare(
        "INSERT INTO tenant_account_config (account_config_id, tenant_id) VALUES (?, ?)",
      )
        .bind(accountConfigId, tenantId)
        .run(),

    addFolderSetting: (mailboxId: string) =>
      inObject(({ mail }) =>
        mail.accountSetting.upsert({
          accountConfigId,
          name: `MailboxDisplayName#${mailboxId}`,
          value: { kind: "String", value: "Projects" },
        }),
      ),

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

    /** A mailbox with mail, an invitation in its outbox and every setting that names it. */
    addMailbox: (tag: string): Promise<Mailbox> =>
      inObject(async ({ mail, searchIndex }, { sql }) => {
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
          "INSERT INTO message (message_id, mailbox_id, uid, sequence_number, rfc822_size, internal_date, envelope_id, root_body_part_id, created_at, updated_at) VALUES (?, ?, 1, 1, 1, 0, '', '', 0, 0)",
          `message-${tag}`,
          mailboxId,
        );
        sql.exec(
          "INSERT INTO thread_message (thread_message_id, account_config_id, thread_id, message_id, mailbox_id, uid, reference_order, internal_date, sent_date, is_read, has_attachment, star, has_stars, is_deleted, category, subject, created_at, updated_at) VALUES (?1, ?2, ?1, ?3, ?4, 1, 0, 0, 0, 1, 0, 'none', 0, 0, 'uncategorized', ?5, 0, 0)",
          `row-${tag}`,
          accountConfigId,
          `message-${tag}`,
          mailboxId,
          tag,
        );
        await searchIndex.sync([`row-${tag}`]);
        await env.MAIL.put(`accounts/${accountConfigId}/${accountId}/messages/${tag}`, tag);
        return { accountId, mailboxId };
      }),

    /** What the app does when somebody removes a mailbox. */
    remove: (accountId: string) =>
      inObject(async (object) => {
        const queue = {
          send: async (envelope: QueueEnvelope) => void sent.push(envelope),
          sendBatch: async (messages: { body: QueueEnvelope }[]) =>
            void sent.push(...messages.map(({ body }) => body)),
        };
        Object.defineProperty(object, "env", {
          value: { ...object.env, FANOUT_QUEUE: queue, MUTATION_QUEUE: queue },
        });
        const response = await object.api(
          new Request(`http://localhost/api/accounts/${accountId}`, { method: "DELETE" }),
          { kind: "user", accountConfigId, sub: tenantId, email: "person@remit.test" },
          false,
          tenantId,
          "remove",
          "Host",
        );
        return response.status;
      }),

    /** The mail database as the release before the clean-up left it. */
    beforeCleanUp: () =>
      inObject(async (_, storage) => {
        await storage.deleteAll();
        await migrateDurableObject(drizzle(storage), olderRelease);
      }),

    /** The object starts on this release, and its alarm has run. */
    startOnThisRelease: async () => {
      await evictDurableObject(stub);
      await vi.waitFor(
        async () =>
          expect(await inObject(async (_, { kv }) => kv.get("goneFolderSettingsDropped"))).toBe(
            true,
          ),
        20_000,
      );
    },

    /** What was left of a mailbox that an earlier version removed, once its mail was gone. */
    removedEarlier: ({ accountId, mailboxId }: Mailbox, tag: string) =>
      inObject(async ({ mail, searchIndex }, { sql }) => {
        await mail.account.update(accountId, { deletedAt: Date.now() + 1, isActive: false });
        sql.exec("DELETE FROM mailbox WHERE mailbox_id = ?", mailboxId);
        sql.exec("DELETE FROM outbox_message WHERE account_id = ?", accountId);
        sql.exec("DELETE FROM message WHERE message_id = ?", `message-${tag}`);
        sql.exec("DELETE FROM thread_message WHERE thread_message_id = ?", `row-${tag}`);
        await searchIndex.sync([`row-${tag}`]);
        await env.MAIL.delete(`accounts/${accountConfigId}/${accountId}/messages/${tag}`);
      }),

    /** Hands the queued clean-up jobs over one by one, until none is left. */
    runQueue: async () => {
      const outcomes: string[] = [];
      for (let job = sent.shift(); job !== undefined; job = sent.shift()) {
        const envelope = job;
        const report = await inObject((object) => object.consume("fanout", envelope, 1));
        outcomes.push(`${envelope.event.type} ${JSON.stringify(report.outcome)}`);
        if (report.outcome !== "Acked") throw new Error(JSON.stringify(report));
      }
      return outcomes;
    },

    deliver: (family: "sync" | "smtp", event: ReaderEvent) =>
      inObject((object) =>
        object.consume(family, envelopeOf({ tenantId, correlationId: "late" }, event), 1),
      ),
  };
};
