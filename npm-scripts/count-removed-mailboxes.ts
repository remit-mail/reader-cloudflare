import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { cfApi, resolveAccountId } from "./cf-api.mjs";
import { PROJECT } from "./env.mjs";
import { countRemovedMailboxes } from "./removed-mailbox-count";
import { parseStage, stageSuffix } from "./stages.mjs";
import { requireEnv } from "./tofu.mjs";
import { readJsonc } from "./wrangler-config.mjs";

// Counts what the clean-up of removed mailboxes would touch on a stage. It sends
// SELECT statements only and prints counts, never an address or an id. The token
// needs D1 Read, and Workers Scripts Write because Cloudflare asks that for any
// query on a Durable Object.

interface D1Result {
  readonly results: Record<string, unknown>[];
  readonly meta: { readonly rows_written: number };
}

interface ObjectResults {
  readonly error?: string;
  readonly results: {
    readonly columns: string[];
    readonly rows: unknown[][];
    readonly meta: { readonly rows_written?: number };
  }[];
}

const root = join(import.meta.dirname, "..");
const name = `${PROJECT}${stageSuffix(parseStage(process.argv[2]))}`;
requireEnv(
  ["CLOUDFLARE_API_TOKEN"],
  "make a short-lived token with D1 Read and Workers Scripts Write; the debug token cannot query a Durable Object",
);
const token = process.env.CLOUDFLARE_API_TOKEN;
const account = `/accounts/${await resolveAccountId(token)}`;

// The paths hold ids, so an error names the step and Cloudflare's own message only.
const call = async <T>(what: string, method: string, path: string, body?: unknown): Promise<T> => {
  try {
    return await cfApi(token, method, `${account}${path}`, body);
  } catch (error) {
    const reason = error instanceof Error ? error.message.replace(/^\S+ \S+ /, "") : "";
    throw new Error(`${what} ${reason}`);
  }
};

const readOnly = (written: number | undefined): void => {
  if (written) throw new Error(`a count wrote ${written} rows`);
};

const statementsIn = (folder: string, suffix: string): string[] => {
  const migration = readdirSync(join(root, folder)).find((entry) => entry.endsWith(suffix));
  if (migration === undefined) throw new Error(`${folder} has no migration ${suffix}`);
  return readFileSync(join(root, folder, migration, "migration.sql"), "utf8").split(
    "--> statement-breakpoint",
  );
};

const databases = await call<{ name: string; uuid: string }[]>(
  "finding the app database",
  "GET",
  `/d1/database?name=${name}`,
);
const database = databases.find((candidate) => candidate.name === name);
const { class_name: className } = readJsonc(
  join(root, "wrangler.jsonc"),
).durable_objects.bindings.find((binding: { name: string }) => binding.name === "TENANT_MAIL");
const namespaces = await call<{ id: string; script: string; class: string }[]>(
  "finding the mail databases",
  "GET",
  "/workers/durable_objects/namespaces?per_page=1000",
);
const namespace = namespaces.find(
  (candidate) => candidate.script === name && candidate.class === className,
);
if (database === undefined || namespace === undefined) {
  throw new Error(`${name} has no app database or no mail databases in this account`);
}

const { steps, unfinished } = await countRemovedMailboxes({
  appMigration: statementsIn("migrations", "_empty_removed_mailboxes"),
  mailMigration: statementsIn("migrations/mail", "_drop_rows_without_owner"),
  app: async (sql) => {
    const [result] = await call<D1Result[]>(
      "counting in the app database",
      "POST",
      `/d1/database/${database.uuid}/query`,
      { sql },
    );
    readOnly(result?.meta.rows_written);
    return result?.results ?? [];
  },
  mail: async (tenantId, sql, params) => {
    const { error, results } = await call<ObjectResults>(
      "counting in a mail database",
      "POST",
      `/workers/durable_objects/namespaces/${namespace.id}/query/v2`,
      { durable_object_name: tenantId, jurisdiction: "none", queries: [{ sql, params }] },
    );
    if (error !== undefined) throw new Error(`counting in a mail database: ${error}`);
    return results.flatMap(({ columns, rows, meta }) => {
      readOnly(meta.rows_written);
      return rows.map((row) => Object.fromEntries(columns.map((column, at) => [column, row[at]])));
    });
  },
});

console.table(
  Object.fromEntries(
    steps.map(({ step, touched, existing, unknown }) => [
      step,
      { touched, "of an existing mailbox": existing, "can't tell": unknown },
    ]),
  ),
);
console.log(`removed mailboxes whose folders are still stored: ${unfinished}`);
