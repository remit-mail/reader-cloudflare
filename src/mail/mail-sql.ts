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
  | { readonly state: "Done"; readonly results: StatementResult[] }
  | { readonly state: "Failed"; readonly name: string; readonly message: string };

// The caller runs another release than this object. Nothing was done.
export interface OtherRelease {
  readonly state: "OtherRelease";
}

const runStatement = (
  sql: SqlStorage,
  { sql: query, params, method, rowMode }: MailStatement,
): StatementResult => {
  const cursor = sql.exec(query, ...params);
  if (method === "run") return null;
  // Read to the end: a cursor left open keeps its tables locked against a DROP.
  const rows: MailRow[] = [...(rowMode === "object" ? cursor : cursor.raw())];
  return method === "all" ? rows : rows[0];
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

// Cloudflare refuses a call that carries over 32 MiB either way. Half of that leaves
// room for one unit that starts below it and ends above it.
const CALL_BYTES = 16 * 1024 * 1024;

// A string takes two bytes for each character once one of them is outside Latin-1.
const bytesOf = (value: unknown): number => {
  if (typeof value === "string") return 2 * value.length;
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return value.byteLength;
  if (typeof value !== "object" || value === null) return 8;
  return Object.values(value).reduce<number>((bytes, part) => bytes + bytesOf(part), 0);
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
    const answer = runUnit(storage, unit);
    answers.push(answer);
    bytes += bytesOf(answer);
  }
  return answers;
};
