import { env as testEnv } from "cloudflare:workers";
import { expect, it } from "vitest";
import { countRemovedMailboxes, type StepCount } from "../../npm-scripts/removed-mailbox-count";
import type { Env } from "../../src/env";
import { cleanUpStatements, person } from "../fixtures/person";

const env = testEnv as unknown as Env;

it("counts the rows that the clean-up then touches, and whose they are", async () => {
  const both = person("count-both");
  const only = person("count-only");
  const never = person("count-never");
  const people = [both, only, never];
  for (const owner of people) {
    await owner.beforeCleanUp();
    await owner.enrol();
  }
  await both.addMailbox("kept");
  await never.addMailbox("untouched");
  // An import made elsewhere, for an address that a removed and a kept mailbox share.
  await both.addImport({ accountId: "an-id-from-elsewhere", email: "kept@example.com" });
  await both.removedEarlier(await both.addMailbox("gone"), "gone");
  await env.DB.exec(
    "UPDATE account SET email = 'kept@example.com' WHERE email = 'gone@example.com'",
  );
  await only.removedEarlier(await only.addMailbox("goneonly"), "goneonly");
  await never.addFolderSetting("a-folder-that-is-gone");

  const { steps, unfinished } = await countRemovedMailboxes({
    appMigration: cleanUpStatements.app,
    mailMigration: cleanUpStatements.mail,
    app: async (sql) => (await env.DB.prepare(sql).all()).results,
    mail: (tenantId, sql, params) => {
      const owner = people.find((candidate) => candidate.tenantId === tenantId);
      if (owner === undefined) throw new Error("nobody has that tenant id");
      return owner.inObject(async (_, storage) => storage.sql.exec(sql, ...params).toArray());
    },
  });

  const settingsBefore = await env.DB.prepare("SELECT count(*) AS n FROM account_setting").first(
    "n",
  );
  const touched: number[] = [];
  for (const statement of cleanUpStatements.app) {
    touched.push((await env.DB.prepare(statement).run()).meta.changes);
  }
  const settingsAfter = await env.DB.prepare("SELECT count(*) AS n FROM account_setting").first(
    "n",
  );
  for (const statement of cleanUpStatements.mail) {
    let changes = 0;
    for (const owner of people) {
      changes += await owner.inObject(async (_, { sql }) => {
        sql.exec(statement);
        return Number(sql.exec("SELECT changes() AS n").one().n);
      });
    }
    touched.push(changes);
  }
  for (const owner of people) await owner.startOnThisRelease();
  const settingsAtLast = await env.DB.prepare("SELECT count(*) AS n FROM account_setting").first(
    "n",
  );
  touched.push(Number(settingsAfter) - Number(settingsAtLast));

  expect(Number(settingsBefore)).toBeGreaterThan(Number(settingsAfter));
  expect(steps.map((step) => step.touched)).toEqual(touched);
  const row = (at: number): StepCount | undefined => steps[at];
  expect(steps.slice(0, 5).map(({ existing }) => existing)).toEqual([0, 0, 0, 0, 0]);
  expect(steps.slice(0, 5).map(({ unknown }) => unknown)).toEqual([0, 1, 0, 0, 0]);
  // One invitation of each person who removed a mailbox. Only one has another mailbox too.
  expect(row(5)).toMatchObject({ touched: 2, existing: 0, unknown: 1 });
  // One folder of somebody with both kinds, and one of somebody who never removed a mailbox.
  expect(row(9)).toMatchObject({ touched: 2, existing: 1, unknown: 1 });
  expect(unfinished).toBe(0);
});
