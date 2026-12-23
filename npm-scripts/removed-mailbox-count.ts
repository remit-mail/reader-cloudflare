import { SETTING_NAME_SEPARATOR } from "@remit/data-ports/account-settings";
import { AccountSettingName } from "@remit/domain-enums";

type Row = Readonly<Record<string, unknown>>;

export interface CountSources {
  /** The statements of the two clean-up migrations, in order. */
  readonly appMigration: readonly string[];
  readonly mailMigration: readonly string[];
  readonly app: (sql: string) => Promise<readonly Row[]>;
  readonly mail: (tenantId: string, sql: string, params: string[]) => Promise<readonly Row[]>;
}

export interface StepCount {
  readonly step: string;
  /** Rows the step deletes or changes. */
  readonly touched: number;
  /** Of those, rows of a mailbox that still exists. */
  readonly existing: number;
  /** Of those, rows that may be of a mailbox that still exists; nothing stored says so. */
  readonly unknown: number;
}

export interface RemovedMailboxCount {
  readonly steps: readonly StepCount[];
  /** Removed mailboxes whose folders are still stored, because their mail was never cleaned up. */
  readonly unfinished: number;
}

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

const appSteps = async ({ app, appMigration }: CountSources): Promise<StepCount[]> => {
  const [settings, documents, refs, states, accounts, ...others] = appMigration.map(statementOf);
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

const peopleOf = async ({ app, appMigration }: CountSources): Promise<Person[]> => {
  const [settings] = appMigration.map(statementOf);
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

const added = (left: StepCount, right: StepCount | undefined): StepCount => ({
  step: left.step,
  touched: left.touched + (right?.touched ?? 0),
  existing: left.existing + (right?.existing ?? 0),
  unknown: left.unknown + (right?.unknown ?? 0),
});

const NOT_A_FOLDER = "value NOT IN (SELECT mailbox_id FROM mailbox)";

/** What the clean-up of removed mailboxes would touch. It only reads. */
export const countRemovedMailboxes = async (
  sources: CountSources,
): Promise<RemovedMailboxCount> => {
  const deletes = sources.mailMigration.map(statementOf);
  const nobody: Person = {
    tenantId: "",
    removed: "[]",
    folderSettings: "[]",
    removedCount: 0,
    livingCount: 0,
  };
  let steps = [
    ...deletes.map(({ table }) => `mail: delete ${table}`),
    "app: delete settings of folders that are gone",
  ].map((step) => ownerless(step, 0, nobody));
  let unfinished = 0;
  for (const person of await peopleOf(sources)) {
    const one = async (sql: string, ...params: string[]): Promise<number> =>
      numberOf((await sources.mail(person.tenantId, `SELECT ${sql} AS n`, params))[0]?.n);
    const counts: number[] = [];
    for (const { table, condition } of deletes) {
      counts.push(await one(`(SELECT count(*) FROM \`${table}\` WHERE ${condition})`));
    }
    counts.push(
      await one(`(SELECT count(*) FROM json_each(?) WHERE ${NOT_A_FOLDER})`, person.folderSettings),
    );
    steps = steps.map((step, index) =>
      added(step, ownerless(step.step, counts[index] ?? 0, person)),
    );
    unfinished += await one(
      "(SELECT count(DISTINCT account_id) FROM mailbox WHERE account_id IN (SELECT value FROM json_each(?)))",
      person.removed,
    );
  }
  return { steps: [...(await appSteps(sources)), ...steps], unfinished };
};
