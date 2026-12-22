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
  const rows = rowMode === "object" ? cursor : cursor.raw();
  return method === "all" ? [...rows] : rows.next().value;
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

export const runMailUnits = (
  storage: DurableObjectStorage,
  units: readonly MailUnit[],
): MailUnitResult[] => units.map((unit) => runUnit(storage, unit));
