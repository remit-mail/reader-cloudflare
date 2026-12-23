import { env as testEnv } from "cloudflare:workers";
import { eml, FakeImapServer } from "@remit/mailbox-service/test-helpers/fake-imap";
import { expect, it } from "vitest";
import type { Env } from "../../src/env";
import { personWith } from "../fixtures/person";
import { folderIn, syncFolder } from "../fixtures/tenant-mail";

const env = testEnv as unknown as Env;

type Query = (sql: string) => Promise<Record<string, unknown>[]>;

/** Every row of every table that holds the text, as `table: row`. */
const rowsWith = async (query: Query, text: string): Promise<string[]> => {
  const tables = await query(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_cf%' ESCAPE '\\' AND name NOT LIKE 'thread_message_fts_%'",
  );
  const found: string[] = [];
  for (const { name } of tables) {
    for (const row of await query(`SELECT * FROM "${name}"`)) {
      const json = JSON.stringify(row);
      if (json.includes(text)) found.push(`${name}: ${json}`);
    }
  }
  return found;
};

it("keeps nothing of a removed mailbox in D1, the mail object and R2, and drops its late jobs", async () => {
  const { accountConfigId, api, deliver, inObject, jobs } = await personWith("removed-account");
  const inApp: Query = async (sql) => (await env.DB.prepare(sql).all()).results;
  const inMail: Query = (sql) =>
    inObject(async (_, { storage }) => storage.sql.exec(sql).toArray());

  const connect = async (email: string) => {
    const response = await api("POST", "/accounts", {
      email,
      username: email,
      password: "password",
      imapHost: "127.0.0.1",
      imapPort: 1,
      imapTls: false,
      imapStartTls: false,
      smtpEnabled: true,
      smtpHost: "127.0.0.1",
      smtpPort: 1,
      smtpTls: false,
      smtpStartTls: false,
      smtpPassword: "smtp-password",
    });
    expect(response.ok).toBe(true);
    const { accountId } = await response.json<{ accountId: string }>();
    const file = `accounts/${accountConfigId}/${accountId}/file`;
    await env.MAIL.put(file, "content");
    const server = new FakeImapServer();
    server.addFolder("Projects");
    server.deliver(
      "Projects",
      eml({ From: "friend@remit.test", Subject: `Mail of ${email}`, "Message-ID": `<1.${email}>` }),
    );
    const { folderId, messageId } = await inObject(async (stores) => {
      const { mail } = stores;
      const mailboxId = await folderIn(mail, accountId, "Projects");
      await mail.mailboxSpecialUse.create(mailboxId, "Archive");
      for (const name of [
        `AccountSignaturePlainText#${accountId}`,
        `MailboxDisplayName#${mailboxId}`,
      ]) {
        await mail.accountSetting.upsert({
          accountConfigId,
          name,
          value: { kind: "String", value: email },
        });
      }
      const { syncedMessageIds } = await syncFolder(
        stores,
        server,
        mailboxId,
        accountId,
        accountConfigId,
      );
      const [messageId = ""] = syncedMessageIds;
      expect(messageId).not.toBe("");
      return { folderId: mailboxId, messageId };
    });
    const sent = await api("POST", "/outbox", {
      accountId,
      toAddresses: ["recipient@remit.test"],
      subject: "Waiting",
      textBody: "This mail waits in the outbox.",
      sendImmediately: true,
    });
    expect(sent.ok).toBe(true);
    return { accountId, email, file, folderId, messageId };
  };
  const heldOf = async (mailbox: Awaited<ReturnType<typeof connect>>) => {
    const { accountId, email, folderId, messageId } = mailbox;
    const rows = [];
    for (const query of [inApp, inMail]) {
      for (const text of [accountId, folderId, messageId, email]) {
        rows.push(...(await rowsWith(query, text)));
      }
    }
    return rows;
  };
  const secretsOf = async (accountId: string) =>
    env.DB.prepare(
      "SELECT password_hash, smtp_password_hash, oauth_refresh_token_hash FROM account WHERE account_id = ?",
    )
      .bind(accountId)
      .first();

  const kept = await connect("kept@remit.test");
  const removed = await connect("removed@remit.test");
  const heldOfKept = await heldOf(kept);
  expect(await secretsOf(removed.accountId)).toMatchObject({
    password_hash: expect.any(String),
    smtp_password_hash: expect.any(String),
  });
  const late = jobs.filter(
    ({ event }) => "accountId" in event && event.accountId === removed.accountId,
  );
  expect(late.map(({ event }) => event.type)).toEqual(
    expect.arrayContaining(["SYNC_MAILBOXES", "SEND_MESSAGE"]),
  );
  jobs.length = 0;

  expect((await api("DELETE", `/accounts/${removed.accountId}`)).status).toBe(200);
  expect(await secretsOf(removed.accountId)).toEqual({
    password_hash: null,
    smtp_password_hash: null,
    oauth_refresh_token_hash: null,
  });

  for (const job of jobs.splice(0)) expect(await deliver(job)).toBe("Acked");
  const cleanUp = jobs.splice(0);
  expect(cleanUp.map(({ event }) => event)).toMatchObject([
    { type: "FinalizeAccountDataPurge", kind: "subtrees" },
    { type: "FinalizeAccountDataPurge", kind: "container" },
  ]);
  // The queue keeps no order: the job that deletes the account can run before the mail's.
  for (const job of cleanUp.reverse()) expect(await deliver(job)).toBe("Acked");
  expect(await heldOf(removed)).toEqual([]);
  expect(await env.MAIL.head(removed.file)).toBeNull();
  expect(await heldOf(kept)).toEqual(heldOfKept);
  expect(await env.MAIL.head(kept.file)).not.toBeNull();

  for (const job of late) expect(await deliver(job)).toBe("Acked");
  expect(await heldOf(removed)).toEqual([]);
});
