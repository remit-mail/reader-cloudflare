import { SETTING_NAME_SEPARATOR } from "@remit/data-ports/account-settings";
import { AccountSettingName } from "@remit/domain-enums";
import type { Env } from "../env";
import { errorKindOf } from "../error-kind";
import { log } from "../log";
import type { RemovedMailboxCount, StepCount } from "../operator-settings-contract";
import { tenantsOf } from "../scheduler";
import { tenantMail } from "../stubs";
import appCleanUp from "./20261223100000_empty_removed_mailboxes/migration.sql";
import mailCleanUp from "./20261223133812_drop_rows_without_owner/migration.sql";

type Row = Readonly<Record<string, unknown>>;

type AppReader = (sql: string) => Promise<readonly Row[]>;

const statementsIn = (migration: string): readonly Statement[] =>
  migration.split("--> statement-breakpoint").map(statementOf);

interface Statement {
  readonly table: string;
  readonly value: string;
  readonly condition: string;
}

// A statement of the migration, taken apart so that the count selects the rows
// with the very condition that deletes or changes them.
const statementOf = (text: string): Statement => {
  const sql = text.replace(/^\s*--.*$/gm, "").replace(/;\s*$/, "");
  const table = /^\s*(?:DELETE FROM|UPDATE) `(\w+)`/.exec(sql)?.[1];
  let depth = 0;
  const where = [...sql.matchAll(/[()]|\bWHERE\b/g)].find(([token]) => {
    if (token === "(") depth += 1;
    if (token === ")") depth -= 1;
    return token === "WHERE" && depth === 0;
  });
  if (table === undefined || where === undefined) throw new Error("not a clean-up statement");
  return {
    table,
    value: sql.slice(sql.indexOf("=") + 1, where.index),
    condition: sql.slice(where.index + "WHERE".length),
  };
};

const FOLDER_SETTINGS = [
  AccountSettingName.MailboxDisplayName,
  AccountSettingName.MailboxMuted,
  AccountSettingName.MailboxRole,
];

const living = (table: string, condition: string): string =>
  `EXISTS (SELECT 1 FROM account AS living WHERE living.deleted_at IS NULL
    AND living.account_config_id = ${table}.account_config_id AND (${condition}))`;

const entriesOf = (json: string, path: string, condition: string): string =>
  `(SELECT count(*) FROM json_each(${json}, '${path}') AS entry WHERE ${condition})`;

const ENTRY_OF_LIVING = living("config_import", "living.account_id = entry.value->>'accountId'");

// The entry names an id that is not in use, and the address of a mailbox that is.
const ENTRY_MAYBE_OF_LIVING = `NOT EXISTS (
    SELECT 1 FROM account WHERE account.account_id = entry.value->>'accountId'
  ) AND ${living("config_import", "lower(trim(living.email)) = lower(trim(entry.value->>'email'))")}`;

const loses = (before: string, after: string, path: string, condition: string): string =>
  `${entriesOf(before, path, condition)} > ${entriesOf(after, path, condition)}`;

const numberOf = (value: unknown): number => Number(value ?? 0);

const appSteps = async (app: AppReader): Promise<StepCount[]> => {
  const [settings, documents, refs, states, accounts, ...others] = statementsIn(appCleanUp);
  if (!settings || !documents || !refs || !states || !accounts || others.length > 0) {
    throw new Error("the app migration has other statements than this count knows");
  }
  const count = async (
    step: string,
    { table, condition }: Statement,
    existing: string,
    unknown = "0",
  ): Promise<StepCount> => {
    const [row] = await app(
      `SELECT count(*) AS touched, sum(${existing}) AS existing, sum(${unknown}) AS unknown
       FROM \`${table}\` WHERE ${condition}`,
    );
    return {
      step,
      touched: numberOf(row?.touched),
      existing: numberOf(row?.existing),
      unknown: numberOf(row?.unknown),
    };
  };
  // The state is set after the references are gone, so it is counted on what they become.
  const settled = {
    ...states,
    condition: states.condition.replace("`unresolved_refs`", () => refs.value),
  };
  return [
    await count(
      "app: delete settings",
      settings,
      living(
        "account_setting",
        `instr(account_setting.name, '${SETTING_NAME_SEPARATOR}' || living.account_id) > 0
         OR account_setting.value->>'value' = living.account_id`,
      ),
    ),
    await count(
      "app: take mailboxes out of stored imports",
      documents,
      loses("document", documents.value, "$.accounts", ENTRY_OF_LIVING),
      loses("document", documents.value, "$.accounts", ENTRY_MAYBE_OF_LIVING),
    ),
    await count(
      "app: take folder references out of open imports",
      refs,
      loses("unresolved_refs", refs.value, "$", ENTRY_OF_LIVING),
    ),
    await count(
      "app: close imports that wait for nothing else",
      settled,
      `${entriesOf("unresolved_refs", "$", ENTRY_OF_LIVING)} > 0`,
    ),
    await count("app: empty accounts", accounts, "is_active = 1"),
  ];
};

interface Person {
  readonly tenantId: string;
  readonly removed: string;
  readonly folderSettings: string;
  readonly removedCount: number;
  readonly livingCount: number;
}

const peopleOf = async (app: AppReader): Promise<Person[]> => {
  const [settings] = statementsIn(appCleanUp);
  if (settings === undefined) throw new Error("the app migration is empty");
  const accounts = (columns: string, condition: string): string =>
    `(SELECT ${columns} FROM account WHERE account.account_config_id = person.account_config_id AND deleted_at ${condition})`;
  const rows = await app(
    `SELECT tenant_id,
       ${accounts("json_group_array(account_id)", "IS NOT NULL")} AS removed,
       ${accounts("count(*)", "IS NOT NULL")} AS removed_count,
       ${accounts("count(*)", "IS NULL")} AS living_count,
       (SELECT json_group_array(substr(name, instr(name, '${SETTING_NAME_SEPARATOR}') + 1))
        FROM account_setting
        WHERE account_setting.account_config_id = person.account_config_id
          AND substr(name, 1, instr(name, '${SETTING_NAME_SEPARATOR}') - 1)
            IN (${FOLDER_SETTINGS.map((name) => `'${name}'`).join()})
          AND NOT (${settings.condition})) AS folder_settings
     FROM tenant_account_config AS person`,
  );
  return rows.map((row) => ({
    tenantId: String(row.tenant_id),
    removed: String(row.removed),
    folderSettings: String(row.folder_settings),
    removedCount: numberOf(row.removed_count),
    livingCount: numberOf(row.living_count),
  }));
};

// These rows point at a folder or an outgoing mail that is gone, so nothing says
// whose they were. Only for a person with both kinds of mailbox is that open.
const ownerless = (step: string, touched: number, person: Person): StepCount => ({
  step,
  touched,
  existing: person.removedCount === 0 ? touched : 0,
  unknown: person.removedCount > 0 && person.livingCount > 0 ? touched : 0,
});

const added = (left: StepCount, right: StepCount): StepCount => ({
  step: left.step,
  touched: left.touched + right.touched,
  existing: left.existing + right.existing,
  unknown: left.unknown + right.unknown,
});

interface MailCount {
  readonly steps: readonly StepCount[];
  readonly unfinished: number;
  readonly mailsWithoutFolder: number;
}

const DELETES = statementsIn(mailCleanUp);

const MAIL_STEPS = [
  ...DELETES.map(({ table }) => `mail: delete ${table}`),
  "app: delete settings of folders that are gone",
];

// One SELECT, so that each person's mail database is read once.
const MAIL_QUERY = `SELECT ${[
  ...DELETES.map(
    ({ table, condition }) => `(SELECT count(*) FROM \`${table}\` WHERE ${condition})`,
  ),
  "(SELECT count(*) FROM json_each(?1) WHERE value NOT IN (SELECT mailbox_id FROM mailbox))",
]
  .map((counted, at) => `${counted} AS step_${at}`)
  .join()}, (SELECT count(DISTINCT account_id) FROM mailbox
    WHERE account_id IN (SELECT value FROM json_each(?2))) AS unfinished,
  (SELECT count(*) FROM message
    WHERE mailbox_id NOT IN (SELECT mailbox_id FROM mailbox)) AS mails_without_folder`;

const mailCountOf = async (env: Env, person: Person): Promise<MailCount> => {
  const [row] = await tenantMail(env, person.tenantId).readRows(MAIL_QUERY, [
    person.folderSettings,
    person.removed,
  ]);
  if (row === undefined) throw new Error("a mail database answered no count");
  return {
    steps: MAIL_STEPS.map((step, at) => ownerless(step, numberOf(row[`step_${at}`]), person)),
    unfinished: numberOf(row.unfinished),
    mailsWithoutFolder: numberOf(row.mails_without_folder),
  };
};

/**
 * What the clean-up of removed mailboxes would delete or change, for everybody. It only reads.
 * `onStop` gets the error of a mail database that could not be read.
 */
export const countRemovedMailboxes = async (
  env: Env,
  onStop?: (error: unknown) => void,
): Promise<RemovedMailboxCount> => {
  const app: AppReader = async (sql) => {
    const { results, meta } = await env.DB.prepare(sql).all();
    if (meta.rows_written > 0) throw new Error("a count may not write");
    return results;
  };
  const ofApp = await appSteps(app);
  const expected = await tenantsOf(env);
  const people = new Map((await peopleOf(app)).map((person) => [person.tenantId, person]));
  let total: MailCount = {
    steps: MAIL_STEPS.map((step) => ({ step, touched: 0, existing: 0, unknown: 0 })),
    unfinished: 0,
    mailsWithoutFolder: 0,
  };
  let counted = 0;
  try {
    for (const tenantId of expected) {
      const person = people.get(tenantId);
      if (person === undefined) continue;
      const { steps, unfinished, mailsWithoutFolder } = await mailCountOf(env, person);
      total = {
        steps: total.steps.map((step, at) => added(step, steps[at] ?? step)),
        unfinished: total.unfinished + unfinished,
        mailsWithoutFolder: total.mailsWithoutFolder + mailsWithoutFolder,
      };
      counted += 1;
    }
  } catch (error) {
    // The message may hold a person's id. The people left out show up as missing.
    log.error("removed mailboxes count stopped", { errorKind: errorKindOf(error) });
    onStop?.(error);
  }
  const count = {
    expected: expected.length,
    counted,
    missing: expected.length - counted,
    steps: [...ofApp, ...total.steps],
    unfinished: total.unfinished,
    mailsWithoutFolder: total.mailsWithoutFolder,
  };
  log.info("removed mailboxes counted", { event: "removed-mailboxes.counted", ...count });
  return count;
};
