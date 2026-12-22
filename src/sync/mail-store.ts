import { asyncBatch, type SqliteLimits, type SqliteStore } from "@remit/drizzle-service";
import { durableSQLiteCodecs } from "drizzle-orm/durable-sqlite";
import { drizzle } from "drizzle-orm/sqlite-proxy";
import type { MailStatement, MailUnit, MailUnitResult, StatementResult } from "../mail/mail-sql";
import type { TenantMail } from "../mail/tenant-mail";

export type MailSqlStub = Pick<DurableObjectStub<TenantMail>, "mailSql">;

interface Call {
  readonly units: MailUnit[];
  readonly answers: Promise<MailUnitResult[]>;
}

// One call carries every unit asked for in one turn of the event loop. A
// microtask would be too early: reads started together can reach the driver
// after a different number of awaits. A broken call fails all its units, and the
// next one takes a new stub, because a stub that failed once keeps failing.
const unitRunner = (stub: () => MailSqlStub) => {
  let open: Call | null = null;

  const openCall = (): Call => {
    const units: MailUnit[] = [];
    const answers = scheduler.wait(0).then(() => {
      open = null;
      return stub().mailSql(units);
    });
    return { units, answers };
  };

  return async (statements: readonly MailStatement[]): Promise<StatementResult[]> => {
    open ??= openCall();
    const { units, answers } = open;
    const index = units.push({ statements }) - 1;
    const answer = (await answers)[index];
    if (answer === undefined) throw new Error("mailSql answered fewer units than it was sent");
    if (answer.state === "Failed") {
      throw Object.assign(new Error(answer.message), { name: answer.name });
    }
    return answer.results;
  };
};

// Reader's repositories run on this store as they do on the tenant object's own.
export const openMailStore = (
  stub: () => MailSqlStub,
  { maxBoundParameters }: SqliteLimits,
): SqliteStore<Record<string, unknown>> => {
  const runUnit = unitRunner(stub);
  // `never` fits every row shape drizzle overloads its executors with.
  const runOne = async (statement: MailStatement): Promise<never> =>
    (await runUnit([statement]))[0] as never;
  const db = drizzle(
    {
      all: (sql, params, rowMode) => runOne({ sql, params, method: "all", rowMode }),
      get: (sql, params, rowMode) => runOne({ sql, params, method: "get", rowMode }),
      run: (sql, params) => runOne({ sql, params, method: "run" }),
      batch: runUnit,
    },
    { codecs: durableSQLiteCodecs },
  );
  return { db, batch: asyncBatch(db), maxBoundParameters };
};
