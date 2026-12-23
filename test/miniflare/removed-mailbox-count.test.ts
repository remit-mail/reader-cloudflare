import { env as testEnv } from "cloudflare:workers";
import { dropSettingsOfGoneFolders } from "@remit/drizzle-service";
import { expect, it, vi } from "vitest";
import type { Env } from "../../src/env";
import type { StepCount } from "../../src/operator-settings-contract";
import appCleanUp from "../../src/removed-mailboxes/20261223100000_empty_removed_mailboxes/migration.sql";
import mailCleanUp from "../../src/removed-mailboxes/20261223133812_drop_rows_without_owner/migration.sql";
import { countRemovedMailboxes } from "../../src/removed-mailboxes/count";
import { person } from "../fixtures/mailbox-owner";

const env = testEnv as unknown as Env;

const statementsOf = (migration: string) => migration.split("--> statement-breakpoint");

it("counts the rows that the clean-up then touches, whose they are, and who is missing", async () => {
  const both = person("count-both");
  const only = person("count-only");
  const never = person("count-never");
  const people = [both, only, never];
  for (const owner of people) await owner.enrol();
  const kept = await both.addMailbox("kept");
  await never.addMailbox("untouched");
  // An import made elsewhere, for an address that a removed and a kept mailbox share.
  await both.addImport({ accountId: "an-id-from-elsewhere", email: "kept@example.com" });
  await both.removedEarlier(await both.addMailbox("gone"));
  await env.DB.exec(
    "UPDATE account SET email = 'kept@example.com' WHERE email = 'gone@example.com'",
  );
  await only.removedEarlier(await only.addMailbox("goneonly"));
  await never.addFolderSetting("a-folder-that-is-gone");
  await both.addMailIn(kept.mailboxId);
  await both.addMailIn("a-folder-that-is-gone");
  await never.addMailIn("a-folder-that-is-gone");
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
      changes += await owner.inObject(async (_, { sql }) => {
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
    await owner.inObject(({ stores }) => dropSettingsOfGoneFolders(stores, owner.accountConfigId));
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

  await never.inObject(async (_, { sql }) => sql.exec("DROP TABLE mailbox_flag"));
  expect((await countRemovedMailboxes(env)).missing).toBeGreaterThan(1);
});

it("rolls back a statement that writes", async () => {
  const owner = person("count-writes");
  await owner.addMailbox("written");
  const stub = env.TENANT_MAIL.get(env.TENANT_MAIL.idFromName(owner.tenantId));
  const folders = "SELECT count(*) AS n FROM mailbox";

  await expect(
    Promise.resolve(stub.readRows("DELETE FROM mailbox RETURNING mailbox_id", [])),
  ).rejects.toThrow("may not write");

  expect(await stub.readRows(folders, [])).toEqual([{ n: 1 }]);
});
