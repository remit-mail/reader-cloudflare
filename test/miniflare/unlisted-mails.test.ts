import { env as testEnv } from "cloudflare:workers";
import { expect, it, vi } from "vitest";
import type { Env } from "../../src/env";
import { countUnlistedMails } from "../../src/unlisted-mails";
import { personWith } from "../fixtures/person";
import { accountIn, folderIn } from "../fixtures/tenant-mail";

const env = testEnv as unknown as Env;

interface Folder {
  readonly path: string;
  readonly onServer: number;
  /** One status for each mail stored here. */
  readonly mails: readonly string[];
  readonly specialUse?: string;
  readonly isSyncing?: boolean;
  /** The mail server no longer has it. */
  readonly isGone?: boolean;
}

const mailboxWith = async (tenantId: string, folders: readonly Folder[], isRemoved = false) => {
  const { accountConfigId, inObject } = await personWith(tenantId);
  await env.DB.prepare(
    "INSERT OR IGNORE INTO tenant_account_config (account_config_id, tenant_id) VALUES (?, ?)",
  )
    .bind(accountConfigId, tenantId)
    .run();
  await inObject(async ({ mail }, { storage: { sql } }) => {
    const accountId = await accountIn(mail, accountConfigId);
    for (const {
      path,
      onServer,
      mails,
      specialUse,
      isSyncing = false,
      isGone = false,
    } of folders) {
      const mailboxId = await folderIn(mail, accountId, path);
      sql.exec(
        `UPDATE mailbox SET message_count = ?, special_use = ?, last_message_sync_at = 2,
           initial_sync_completed_at = ?, sync_status = ? WHERE mailbox_id = ?`,
        onServer,
        specialUse === undefined ? null : JSON.stringify([specialUse]),
        isSyncing ? 1 : 2,
        isGone ? "gone" : "synced",
        mailboxId,
      );
      for (const [at, status] of mails.entries()) {
        sql.exec(
          `INSERT INTO message (message_id, mailbox_id, uid, sequence_number, rfc822_size, internal_date,
             envelope_id, root_body_part_id, status, created_at, updated_at)
           VALUES (?, ?, ?, 1, 1, 1, '', '', ?, 1, 1)`,
          `${mailboxId}-${at}`,
          mailboxId,
          at + 1,
          status,
        );
      }
    }
    if (isRemoved) await mail.account.update(accountId, { deletedAt: 1 });
  });
};

it("shows the folders where Remit and the server differ, by role and never by name", async () => {
  await mailboxWith("unlisted-plain", [
    { path: "INBOX", onServer: 2, mails: ["active", "active"] },
    { path: "Rubbish", specialUse: "Junk", onServer: 3, mails: ["active", "deleting"] },
    { path: "Family secrets", onServer: 1, mails: [] },
    { path: "Sent", onServer: 9, mails: ["active"], isSyncing: true },
    { path: "Drafts", onServer: 0, mails: ["active"] },
    { path: "Old plans", onServer: 3, mails: ["active"], isGone: true },
  ]);
  await mailboxWith("unlisted-plain", [{ path: "INBOX", onServer: 5, mails: [] }], true);
  await mailboxWith("unlisted-labels", [
    { path: "INBOX", onServer: 4, mails: ["active"] },
    { path: "Work", onServer: 1, mails: ["active", "active", "active", "moving"] },
    { path: "[Gmail]/All Mail", onServer: 2, mails: ["active"] },
    { path: "[Gmail]/Spam", specialUse: "Junk", onServer: 7, mails: ["active"] },
  ]);
  const line = vi.spyOn(console, "info");

  const count = await countUnlistedMails(env);

  expect(count).toMatchObject({ mailboxes: 2, unreachable: 0, labelFolders: 1 });
  const found = count.folders.map(({ mailbox: _, ...folder }) => folder);
  expect(found).toHaveLength(6);
  expect(found).toEqual(
    expect.arrayContaining([
      { role: "Junk", onServer: 3, listed: 1, syncing: false },
      { role: "Other", onServer: 1, listed: 0, syncing: false },
      { role: "Sent", onServer: 9, listed: 1, syncing: true },
      { role: "Junk", onServer: 7, listed: 1, syncing: false },
      { role: "Drafts", onServer: 0, listed: 1, syncing: false },
      { role: "Other", onServer: 1, listed: 3, syncing: false },
    ]),
  );
  expect(count.allMail).toEqual([
    {
      mailbox: expect.any(Number),
      role: "All",
      onServer: 2,
      listed: 1,
      syncing: false,
      listedInLabels: 5,
    },
  ]);
  expect(new Set(count.folders.map(({ mailbox }) => mailbox))).toEqual(new Set([1, 2]));

  const logged = line.mock.calls.map(String).find((text) => text.includes("unlisted mails"));
  expect(JSON.parse(logged ?? "")).toMatchObject({ ...count });
  expect(logged).not.toMatch(/secrets|Rubbish|Work|Gmail|@|unlisted-(plain|labels)/);

  await env.DB.exec("DELETE FROM tenant_account_config WHERE tenant_id = 'unlisted-labels'");
  expect(await countUnlistedMails(env)).toMatchObject({ mailboxes: 1, unreachable: 1 });
});
