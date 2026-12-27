import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { env as testEnv } from "cloudflare:workers";
import { expect, it } from "vitest";

const { DB: db, TEST_MIGRATIONS: migrations } = testEnv as unknown as {
  DB: D1Database;
  TEST_MIGRATIONS: D1Migration[];
};

const addMailbox = async (accountId: string, person: string, deletedAt: number | null) => {
  await db
    .prepare(
      `INSERT INTO account (account_id, account_config_id, username, email, synced_services, granted_scopes,
        password_hash, oauth_refresh_token_hash, imap_host, imap_port, imap_tls, imap_start_tls, smtp_host,
        smtp_username, smtp_password_hash, is_active, connection_state, last_error, created_at, updated_at, deleted_at)
      VALUES (?, ?, 'me', 'me@example.test', '["Mail"]', '["mail"]', 'password', 'token', 'imap.example.test',
        993, 1, 0, 'smtp.example.test', 'me', 'password', 1, 'authenticated', 'refused', 1, 1, ?)`,
    )
    .bind(accountId, person, deletedAt)
    .run();
  await addSetting(person, `AccountDisplayName#${accountId}`);
  await addSetting(person, `AccountSignaturePlainText#${accountId}`);
};

const addSetting = (person: string, name: string) =>
  db
    .prepare("INSERT INTO account_setting VALUES (?, ?, ?, 'value', 1, 1)")
    .bind(crypto.randomUUID(), person, name)
    .run();

const stored = async () => ({
  accounts: (await db.prepare("SELECT * FROM account ORDER BY account_id").all()).results,
  settings: (await db.prepare("SELECT * FROM account_setting ORDER BY name").all()).results,
});

it("clears a removed mailbox and leaves every other value as it was", async () => {
  await addMailbox("living", "person", null);
  await addMailbox("removed", "person", 2);
  await addMailbox("neighbour", "somebody-else", null);
  await addSetting("person", "MailboxDisplayName#folder");
  await addSetting("person", "Theme");
  await addSetting("somebody-else", "AccountDisplayName#removed");
  const before = await stored();

  // A table of its own for what was applied, because the setup of the tests has applied it already.
  await applyD1Migrations(
    db,
    migrations.filter(({ name }) => name.includes("clear_removed_mailboxes")),
    "applied_again",
  );

  expect(await stored()).toEqual({
    accounts: before.accounts.map((account) =>
      account.account_id === "removed"
        ? {
            ...account,
            username: "",
            email: "",
            password_hash: null,
            oauth_refresh_token_hash: null,
            granted_scopes: "[]",
            imap_host: "",
            smtp_host: "",
            smtp_username: "",
            smtp_password_hash: null,
            last_error: null,
          }
        : account,
    ),
    settings: before.settings.filter(
      ({ account_config_id, name }) =>
        account_config_id !== "person" || !String(name).endsWith("#removed"),
    ),
  });
});
