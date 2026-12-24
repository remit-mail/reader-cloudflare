import { asyncBatch, type SqliteLimits, type SqliteStore } from "@remit/drizzle-service";
import { durableSQLiteCodecs } from "drizzle-orm/durable-sqlite";
import { drizzle } from "drizzle-orm/sqlite-proxy";
import {
  type MailRow,
  type MailStatement,
  type MailUnit,
  type MailUnitResult,
  type StatementResult,
  unitsForOneCall,
} from "../mail/mail-sql";
import { callFor, currentMailJob, type MailCall, type MailJob } from "./mail-call";

interface PendingUnit {
  readonly unit: MailUnit;
  readonly jobs: readonly MailJob[];
  readonly resolve: (results: Promise<StatementResult[]>) => void;
  readonly reject: (error: unknown) => void;
}

const jobsOf = (pending: readonly PendingUnit[]) => new Set(pending.flatMap(({ jobs }) => jobs));

const resultsOf = async (
  jobs: readonly MailJob[],
  answer: MailUnitResult,
): Promise<StatementResult[]> => {
  if (answer.state === "Failed") {
    throw Object.assign(new Error(answer.message), { name: answer.name });
  }
  const { results, rowsLeft } = answer;
  if (rowsLeft === undefined) return results;
  const take = () => callFor(jobs, async () => rowsLeft.take());
  for (let rows = await take(); rows.length > 0; rows = await take()) {
    for (const { result, row } of rows) (results[result] as MailRow[]).push(row);
  }
  return results;
};

// One call carries every unit asked for in one turn of the event loop, or as many of
// them as fit. A microtask would be too early: reads started together can reach the
// driver after a different number of awaits. A broken call fails its own units only:
// what an earlier call committed stays answered.
const unitRunner = (call: MailCall) => {
  let open: PendingUnit[] | null = null;

  const send = async (pending: PendingUnit[]): Promise<void> => {
    while (pending.length > 0) {
      const units = unitsForOneCall(pending.map(({ unit }) => unit));
      const sent = pending.splice(0, units.length);
      try {
        const answers = await callFor(jobsOf(sent), () => call(units));
        if (answers.length === 0) throw new Error("mailSql answered none of its units");
        for (const answer of answers) {
          const answered = sent.shift();
          answered?.resolve(resultsOf(answered.jobs, answer));
        }
        pending.unshift(...sent);
      } catch (error) {
        for (const { reject } of sent) reject(error);
      }
    }
  };

  return (statements: readonly MailStatement[]): Promise<StatementResult[]> => {
    const pending = open ?? [];
    if (open === null) {
      open = pending;
      void scheduler.wait(0).then(() => {
        open = null;
        return send(pending);
      });
    }
    const job = currentMailJob();
    return new Promise((resolve, reject) => {
      pending.push({
        unit: { statements },
        jobs: job === undefined ? [] : [job],
        resolve,
        reject,
      });
    });
  };
};

// Reader writes these in one unit, which is never split, and each takes up to 1 MiB.
const SEARCH_DOCUMENTS_PER_UNIT = 10;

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
    searchDocumentsPerWrite: SEARCH_DOCUMENTS_PER_UNIT,
    db,
    batch: asyncBatch(db),
  };
};
