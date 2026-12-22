import { asyncBatch, type SqliteLimits, type SqliteStore } from "@remit/drizzle-service";
import { durableSQLiteCodecs } from "drizzle-orm/durable-sqlite";
import { drizzle } from "drizzle-orm/sqlite-proxy";
import type { MailStatement, MailUnit, MailUnitResult, StatementResult } from "../mail/mail-sql";
import { callFor, currentMailJob, type MailCall, type MailJob } from "./mail-call";

interface OpenCall {
  readonly units: MailUnit[];
  readonly jobs: Set<MailJob>;
  readonly answers: Promise<MailUnitResult[]>;
}

// One call carries every unit asked for in one turn of the event loop. A
// microtask would be too early: reads started together can reach the driver
// after a different number of awaits. A broken call fails all its units.
const unitRunner = (call: MailCall) => {
  let open: OpenCall | null = null;

  const openCall = (): OpenCall => {
    const units: MailUnit[] = [];
    const jobs = new Set<MailJob>();
    const answers = scheduler.wait(0).then(() => {
      open = null;
      return callFor(jobs, call, units);
    });
    return { units, jobs, answers };
  };

  return async (statements: readonly MailStatement[]): Promise<StatementResult[]> => {
    open ??= openCall();
    const { units, jobs, answers } = open;
    const job = currentMailJob();
    if (job !== undefined) jobs.add(job);
    const index = units.push({ statements }) - 1;
    const answer = (await answers)[index];
    if (answer === undefined) throw new Error("mailSql answered fewer units than it was sent");
    if (answer.state === "Failed") {
      throw Object.assign(new Error(answer.message), { name: answer.name });
    }
    return answer.results;
  };
};

// Cloudflare refuses a call over 32 MiB. A document takes up to 1 MiB, and three jobs
// that index at the same moment share one call.
const SEARCH_DOCUMENTS_PER_CALL = 10;

// Reader's repositories run on this store as they do on the tenant object's own.
export const openMailStore = (
  call: MailCall,
  limits: SqliteLimits,
): SqliteStore<Record<string, unknown>> => {
  const runUnit = unitRunner(call);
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
  return {
    ...limits,
    searchDocumentsPerWrite: SEARCH_DOCUMENTS_PER_CALL,
    db,
    batch: asyncBatch(db),
  };
};
