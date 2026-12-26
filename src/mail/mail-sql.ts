import { RpcTarget } from "cloudflare:workers";
import type { Restored } from "./restore";

export type SqlValue = null | string | number | ArrayBuffer | Uint8Array;

export type StatementMethod = "all" | "get" | "run";

export type RowMode = "array" | "object";

// One finished SQL statement, as drizzle's sqlite-proxy hands it to the driver.
export interface MailStatement {
  readonly sql: string;
  readonly params: readonly SqlValue[];
  readonly method: StatementMethod;
  readonly rowMode?: RowMode | undefined;
}

// Statements that commit together or not at all. A plain read is a unit of one.
export interface MailUnit {
  readonly statements: readonly MailStatement[];
}

export type MailRow = SqlStorageValue[] | Record<string, SqlStorageValue>;

// Every row for `all`, the first row or undefined for `get`, null for `run`.
export type StatementResult = MailRow[] | MailRow | undefined | null;

export type MailUnitResult =
  | {
      readonly state: "Done";
      readonly results: StatementResult[];
      readonly rowsLeft?: RowSource | undefined;
    }
  | { readonly state: "Failed"; readonly name: string; readonly message: string };

export interface MailCaller {
  readonly tenantId: string;
  // What the caller's build agrees on with the tenant object, see npm-scripts/mail-contract.mjs.
  readonly contract: string;
  // The restore the caller's first answer named, null for none. Missing on its first call.
  readonly restore?: string | null | undefined;
}

export type MailAnswer =
  | {
      readonly state: "Done";
      readonly units: MailUnitResult[];
      readonly restored: Restored | undefined;
    }
  // The caller comes from a release with another contract. Nothing was done.
  | { readonly state: "OtherRelease" }
  // The database went back since the caller's first call. Nothing was done.
  | { readonly state: "PutBack" };

const runStatement = (
  sql: SqlStorage,
  { sql: query, params, method, rowMode }: MailStatement,
): StatementResult => {
  const cursor = sql.exec(query, ...params);
  if (method === "run") return null;
  // Read to the end: a cursor left open keeps its tables locked against a DROP.
  const rows: Iterable<MailRow> = rowMode === "object" ? cursor : cursor.raw();
  if (method === "all") return [...rows];
  let first: MailRow | undefined;
  for (const row of rows) first ??= row;
  return first;
};

const runUnit = (storage: DurableObjectStorage, { statements }: MailUnit): MailUnitResult => {
  try {
    return {
      state: "Done",
      results: storage.transactionSync(() =>
        statements.map((statement) => runStatement(storage.sql, statement)),
      ),
    };
  } catch (error) {
    const { name, message } = error instanceof Error ? error : new Error(String(error));
    return { state: "Failed", name, message };
  }
};

// Cloudflare refuses a call that carries over 32 MiB either way. Less than half of that
// leaves room for one unit that starts below it and ends above it.
const CALL_BYTES = 12 * 1024 * 1024;

// A string takes two bytes for each character once one of them is outside Latin-1.
const bytesOf = (value: unknown): number => {
  if (typeof value === "string") return 2 * value.length;
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return value.byteLength;
  if (typeof value !== "object" || value === null) return 8;
  return Object.entries(value).reduce(
    (bytes, [name, part]) => bytes + 2 * name.length + bytesOf(part),
    0,
  );
};

interface RowLeft {
  // The place in the results of the unit of the answer this row belongs to.
  readonly result: number;
  readonly row: MailRow;
}

export interface RowSource {
  // Empty when every row is taken.
  take(): RowLeft[] | Promise<RowLeft[]>;
}

// The rows of one unit that do not fit in the call that read them. They stay in the
// memory of the tenant object, so all rows are of the same moment, until the caller has
// taken them piece by piece.
class RowsLeft extends RpcTarget implements RowSource {
  readonly #rows: RowLeft[];

  constructor(rows: RowLeft[]) {
    super();
    this.#rows = rows;
  }

  take(): RowLeft[] {
    let bytes = 0;
    const end = this.#rows.findIndex(({ row }) => {
      bytes += bytesOf(row);
      return bytes > CALL_BYTES;
    });
    return this.#rows.splice(0, end === -1 ? this.#rows.length : Math.max(end, 1));
  }
}

// A row takes at most 2 MB, so only a read of many rows can fill a call on its own.
const cutToOneCall = ({ statements }: MailUnit, answer: MailUnitResult): MailUnitResult => {
  if (answer.state === "Failed" || bytesOf(answer.results) <= CALL_BYTES) return answer;
  const left: RowLeft[] = [];
  let bytes = 0;
  const results = answer.results.map((rows, result) => {
    if (statements[result]?.method !== "all") return rows;
    return (rows as MailRow[]).filter((row) => {
      bytes += bytesOf(row);
      if (bytes > CALL_BYTES) left.push({ result, row });
      return bytes <= CALL_BYTES;
    });
  });
  return { state: "Done", results, rowsLeft: new RowsLeft(left) };
};

// The units one call can carry, in order, and always the first one.
export const unitsForOneCall = (units: readonly MailUnit[]): MailUnit[] => {
  const [first, ...others] = units;
  if (first === undefined) return [];
  const fitting = [first];
  let bytes = bytesOf(first);
  for (const unit of others) {
    bytes += bytesOf(unit);
    if (bytes > CALL_BYTES) break;
    fitting.push(unit);
  }
  return fitting;
};

// Runs the units in order until the answers fill the call. The caller asks again for
// the units that got no answer; none of them ran.
export const runMailUnits = (
  storage: DurableObjectStorage,
  units: readonly MailUnit[],
): MailUnitResult[] => {
  const answers: MailUnitResult[] = [];
  let bytes = 0;
  for (const unit of units) {
    if (bytes > CALL_BYTES) break;
    const answer = cutToOneCall(unit, runUnit(storage, unit));
    answers.push(answer);
    bytes += bytesOf(answer);
  }
  return answers;
};
