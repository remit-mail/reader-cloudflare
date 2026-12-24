import { env as testEnv } from "cloudflare:workers";
import { eml, FakeImapServer } from "@remit/mailbox-service/test-helpers/fake-imap";
import { expect, it } from "vitest";
import type { Env } from "../../src/env";
import type { QueueEnvelope } from "../../src/queue/routing";
import { personWith } from "../fixtures/person";
import { folderIn, syncFolder } from "../fixtures/tenant-mail";

const env = testEnv as unknown as Env;

type Query = (sql: string) => Promise<Record<string, unknown>[]>;

/** Every row of every table that holds one of the texts, as `table: row`. */
const rowsWith = async (query: Query, texts: string[]): Promise<string[]> => {
  const tables = await query(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_cf%' ESCAPE '\\' AND name NOT LIKE 'thread_message_fts_%'",
  );
  const found: string[] = [];
  for (const { name } of tables) {
    for (const row of await query(`SELECT * FROM "${name}"`)) {
      const json = JSON.stringify(row);
      if (texts.some((text) => json.includes(text))) found.push(`${name}: ${json}`);
    }
  }
  return found;
};

it.each(["AppWorker", "JobsWorker"] as const)(
  "keeps nothing of a removed mailbox in D1, the mail object and R2, and drops its late jobs, in the %s",
  async (fanoutIn) => {
    const { accountConfigId, api, deliver, inObject, jobs, retries } = await personWith(
      `removed-account-${fanoutIn}`,
      fanoutIn,
    );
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
      const folderId = await inObject(async ({ mail }) => {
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
        return mailboxId;
      });
      const messageIds: string[] = [];
      const syncMail = async () => {
        const id = `<${messageIds.length + 1}.${email}>`;
        server.deliver(
          "Projects",
          eml({ From: "friend@remit.test", Subject: `Mail of ${email}`, "Message-ID": id }),
        );
        const { syncedMessageIds } = await inObject((stores) =>
          syncFolder(stores, server, folderId, accountId, accountConfigId),
        );
        expect(syncedMessageIds).toHaveLength(1);
        messageIds.push(...syncedMessageIds);
      };
      await syncMail();
      const sent = await api("POST", "/outbox", {
        accountId,
        toAddresses: ["recipient@remit.test"],
        subject: "Waiting",
        textBody: "This mail waits in the outbox.",
        sendImmediately: true,
      });
      expect(sent.ok).toBe(true);
      return { accountId, email, file, folderId, messageIds, syncMail };
    };
    const heldOf = async (mailbox: Awaited<ReturnType<typeof connect>>) => {
      const { accountId, email, folderId, messageIds } = mailbox;
      const texts = [accountId, folderId, ...messageIds, email];
      return [...(await rowsWith(inApp, texts)), ...(await rowsWith(inMail, texts))];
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
    const [mailJob, lastJob] = cleanUp as [QueueEnvelope, QueueEnvelope];

    // A sync that was already running stores a mail that is not in the job for the mail.
    await removed.syncMail();
    // The job for the mail can fail for good, so the last job leaves nothing on its own.
    expect(await deliver(lastJob)).toBe("Acked");
    expect(await heldOf(removed)).toEqual([]);
    expect(await deliver(mailJob)).toBe("Acked");
    expect(await heldOf(removed)).toEqual([]);
    expect(await env.MAIL.head(removed.file)).toBeNull();
    expect(await heldOf(kept)).toEqual(heldOfKept);
    expect(await env.MAIL.head(kept.file)).not.toBeNull();

    for (const job of late) expect(await deliver(job)).toBe("Acked");
    expect(await heldOf(removed)).toEqual([]);

    // A removal queues its clean-up before it marks the mailbox, so a job that finds
    // no mark deletes nothing and waits for its next try.
    const early = { ...lastJob.event, accountId: kept.accountId } as QueueEnvelope["event"];
    expect(await deliver({ ...lastJob, event: early })).toBe("Retried");
    expect(retries).toEqual([[{ delaySeconds: 10 }]]);
    expect(await heldOf(kept)).toEqual(heldOfKept);
    expect(await env.MAIL.head(kept.file)).not.toBeNull();
  },
);
