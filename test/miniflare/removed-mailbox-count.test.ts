import { env as testEnv } from "cloudflare:workers";
import { ConfigImportRefKind, ConfigImportState, OutboxMessageStatus } from "@remit/domain-enums";
import { dropSettingsOfGoneFolders, type SqliteStores } from "@remit/drizzle-service";
import { expect, it, vi } from "vitest";
import type { Env } from "../../src/env";
import type { StepCount } from "../../src/operator-settings-contract";
import appCleanUp from "../../src/removed-mailboxes/20261223100000_empty_removed_mailboxes/migration.sql";
import mailCleanUp from "../../src/removed-mailboxes/20261223133812_drop_rows_without_owner/migration.sql";
import { countRemovedMailboxes } from "../../src/removed-mailboxes/count";
import { personWith } from "../fixtures/person";
import { accountIn, folderIn } from "../fixtures/tenant-mail";

const env = testEnv as unknown as Env;
const GONE_FOLDER = "a-folder-that-is-gone";

interface Mailbox {
  readonly accountId: string;
  readonly mailboxId: string;
}

const statementsOf = (migration: string) => migration.split("--> statement-breakpoint");

/** Somebody on the list of people who have a mail database. */
const ownerOf = async (tenantId: string) => {
  const { accountConfigId, inObject } = await personWith(tenantId);
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO tenant_key (tenant_id, key_version, wrapped_key, iv) VALUES (?, 1, x'00', x'00')",
    ).bind(tenantId),
    env.DB.prepare(
      "INSERT INTO tenant_account_config (account_config_id, tenant_id) VALUES (?, ?)",
    ).bind(accountConfigId, tenantId),
  ]);
  const addSetting = (name: string, value: string) =>
    inObject(({ mail }) =>
      mail.accountSetting.upsert({
        accountConfigId,
        name: name as `MailboxDisplayName#${string}`,
        value: { kind: "String", value },
      }),
    );
  const addImport = (accountId: string, state: ConfigImportState) =>
    inObject(({ mail }) =>
      mail.configImport.create(
        {
          accountConfigId,
          schemaVersion: 1,
          state,
          // Every account of the fixture has this address, so a removed and a kept one share it.
          document: { accounts: [{ accountId, email: "me@example.test" }] },
          unresolvedRefs:
            state === ConfigImportState.Pending
              ? [
                  {
                    kind: ConfigImportRefKind.FolderRole,
                    accountId,
                    folderPath: "Sent",
                    target: "Sent",
                    mailboxId: "None",
                  },
                ]
              : [],
        },
        [],
      ),
    );

  return {
    tenantId,
    accountConfigId,
    inObject,
    addSetting,
    addImport,

    addMailIn: (mailboxId: string) =>
      inObject((_, { storage }) => {
        storage.sql.exec(
          `INSERT INTO message (message_id, mailbox_id, uid, sequence_number, rfc822_size, internal_date,
            envelope_id, root_body_part_id, created_at, updated_at) VALUES (?, ?, 1, 1, 1, 1, '', '', 1, 1)`,
          crypto.randomUUID(),
          mailboxId,
        );
      }),

    /** A mailbox with one row for each step of the clean-up. */
    addMailbox: async (): Promise<Mailbox> => {
      const mailbox = await inObject(async ({ mail }, { storage: { sql } }) => {
        const accountId = await accountIn(mail, accountConfigId);
        const mailboxId = await folderIn(mail, accountId, "INBOX");
        await mail.outboxMessage.createScheduled([
          {
            message: {
              accountConfigId,
              accountId,
              fromAddress: "me@example.test",
              toAddresses: ["guest@example.test"],
              messageIdValue: `<${crypto.randomUUID()}@example.test>`,
              status: OutboxMessageStatus.queued,
            },
            part: {
              calendarObjectId: crypto.randomUUID(),
              recipient: "guest@example.test",
              method: "Request",
              sequence: 0,
              icalData: "invitation",
            },
          },
        ]);
        sql.exec(
          "INSERT INTO mailbox_special_use_entry (mailbox_special_use_id, mailbox_id, special_use) VALUES (?1, ?1, 'Sent')",
          mailboxId,
        );
        sql.exec(
          "INSERT INTO mailbox_attribute_entry (mailbox_attribute_id, mailbox_id, attribute_name) VALUES (?1, ?1, '\\HasChildren')",
          mailboxId,
        );
        sql.exec(
          "INSERT INTO mailbox_flag (mailbox_flag_id, mailbox_id, flag_name, is_permanent) VALUES (?1, ?1, 'flag', 1)",
          mailboxId,
        );
        return { accountId, mailboxId };
      });
      await addSetting(`AccountDisplayName#${mailbox.accountId}`, "Work");
      await addSetting(`MailboxDisplayName#${mailbox.mailboxId}`, "Projects");
      await addImport(mailbox.accountId, ConfigImportState.Pending);
      return mailbox;
    },

    /** What was left of a mailbox that an earlier version removed, once its mail was gone. */
    removedEarlier: ({ accountId, mailboxId }: Mailbox) =>
      inObject(async ({ mail }, { storage: { sql } }) => {
        await mail.account.update(accountId, { deletedAt: Date.now() + 1, isActive: false });
        sql.exec("DELETE FROM mailbox WHERE mailbox_id = ?", mailboxId);
        sql.exec("DELETE FROM outbox_message WHERE account_id = ?", accountId);
      }),
  };
};

it("counts the rows that the clean-up then touches, whose they are, and who is missing", async () => {
  const both = await ownerOf("count-both");
  const only = await ownerOf("count-only");
  const never = await ownerOf("count-never");
  const people = [both, only, never];
  const kept = await both.addMailbox();
  await never.addMailbox();
  // An import made elsewhere, for the address that the removed and the kept mailbox share.
  await both.addImport("an-id-from-elsewhere", ConfigImportState.Complete);
  await both.removedEarlier(await both.addMailbox());
  await only.removedEarlier(await only.addMailbox());
  await never.addSetting(`MailboxDisplayName#${GONE_FOLDER}`, "Projects");
  await both.addMailIn(kept.mailboxId);
  await both.addMailIn(GONE_FOLDER);
  await never.addMailIn(GONE_FOLDER);
  const line = vi.spyOn(console, "info");

  const count = await countRemovedMailboxes(env);

  const logged = line.mock.calls.map(String).find((text) => text.includes("mailboxes counted"));
  expect(JSON.parse(logged ?? "")).toMatchObject({ ...count });
  for (const { tenantId } of people) expect(logged).not.toContain(tenantId);
  expect(logged).not.toContain("@");
  expect(count).toMatchObject({ expected: 3, counted: 3, missing: 0, unfinished: 0 });
  expect(count.mailsWithoutFolder).toBe(2);

  const touched: number[] = [];
  for (const statement of statementsOf(appCleanUp)) {
    touched.push((await env.DB.prepare(statement).run()).meta.changes);
  }
  for (const statement of statementsOf(mailCleanUp)) {
    let changes = 0;
    for (const owner of people) {
      changes += await owner.inObject((_, { storage: { sql } }) => {
        sql.exec(statement);
        return Number(sql.exec("SELECT changes() AS n").one().n);
      });
    }
    touched.push(changes);
  }
  const settings = async () =>
    Number(await env.DB.prepare("SELECT count(*) AS n FROM account_setting").first("n"));
  const before = await settings();
  for (const owner of people) {
    await owner.inObject((object) =>
      dropSettingsOfGoneFolders(
        (object as unknown as { stores: SqliteStores }).stores,
        owner.accountConfigId,
      ),
    );
  }
  touched.push(before - (await settings()));

  // The clean-up leaves the mails without a folder.
  expect((await countRemovedMailboxes(env)).mailsWithoutFolder).toBe(2);

  const { steps } = count;
  expect(steps.map((step) => step.touched)).toEqual(touched);
  expect(touched.slice(0, 9).every((changes) => changes > 0)).toBe(true);
  const row = (at: number): StepCount | undefined => steps[at];
  expect(steps.slice(0, 5).map(({ existing }) => existing)).toEqual([0, 0, 0, 0, 0]);
  expect(steps.slice(0, 5).map(({ unknown }) => unknown)).toEqual([0, 1, 0, 0, 0]);
  // One invitation of each person who removed a mailbox. Only one has another mailbox too.
  expect(row(5)).toMatchObject({ touched: 2, existing: 0, unknown: 1 });
  // One folder of somebody with both kinds, and one of somebody who never removed a mailbox.
  expect(row(9)).toMatchObject({ touched: 2, existing: 1, unknown: 1 });

  await env.DB.exec("DELETE FROM tenant_account_config WHERE tenant_id = 'count-only'");
  expect(await countRemovedMailboxes(env)).toMatchObject({ expected: 3, counted: 2, missing: 1 });

  await never.inObject((_, { storage }) => storage.sql.exec("DROP TABLE mailbox_flag"));
  await expect(countRemovedMailboxes(env)).rejects.toThrow("no such table: mailbox_flag");
});
