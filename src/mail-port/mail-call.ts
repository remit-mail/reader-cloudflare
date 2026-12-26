import { AsyncLocalStorage } from "node:async_hooks";
import { OtherReleaseError, PutBackError } from "../error-kind";
import type { MailCost } from "../log";
import type { MailUnit, MailUnitResult } from "../mail/mail-sql";
import type { Restored } from "../mail/restore";
import type { TenantMail } from "../mail/tenant-mail";

export type MailSqlStub = Pick<DurableObjectStub<TenantMail>, "mailSql">;

export type MailCall = (units: MailUnit[]) => Promise<MailUnitResult[]>;

export interface MailJob extends MailCost {
  readonly tookMs: number[];
  broken: { readonly error: unknown } | null;
}

export const newMailJob = (): MailJob => {
  const tookMs: number[] = [];
  return {
    mailCalls: 0,
    slowestMailCallMs: 0,
    tookMs,
    get medianMailCallMs() {
      return tookMs.toSorted((left, right) => left - right)[tookMs.length >> 1] ?? 0;
    },
    broken: null,
  };
};

const running = new AsyncLocalStorage<MailJob>();

export const currentMailJob = (): MailJob | undefined => running.getStore();

// Cloudflare may start a new sync object while the old one still runs a job. Only
// a storage access tells the old one so, by failing.
export const readPastCache = (storage: Pick<DurableObjectStorage, "get">) =>
  storage.get("probe", { noCache: true });

// The runtime's words when the object's code has no such method yet.
const NO_METHOD = /does not implement the method "/;

const fromOlderObject = (error: unknown): never => {
  throw error instanceof Error && NO_METHOD.test(error.message) ? new OtherReleaseError() : error;
};

interface Connection {
  readonly stub: () => MailSqlStub;
  readonly tenantId: string;
  readonly contract: string;
}

// An object that keeps what it read from one job to the next.
interface ManyJobs {
  readonly storage: Pick<DurableObjectStorage, "get">;
  // Stops the object that calls, with every job in it.
  readonly stop: () => void;
}

// A caller made for one job, which can run anywhere. All it read ends with that job, so there
// is nothing to stop: each call after a restore is refused, and `runOverMail` fails the job.
interface OneJob {
  readonly storage?: never;
  readonly stop?: never;
}

// Each call of an object starts with a storage access, so one that was replaced stops there.
// The stub is new for each call, because a stub that failed once keeps failing.
//
// What a caller read before a restore is wrong after it, and a job that saved a folder's
// position from it would skip mail. So the first answer decides which restore the caller
// works on, and after another one an object stops: its jobs go back to their queues.
export const mailCaller = ({
  storage,
  stub,
  tenantId,
  contract,
  stop,
}: Connection & (ManyJobs | OneJob)) => {
  let restored: Restored | null | undefined;
  const call: MailCall = async (units) => {
    if (storage !== undefined) await readPastCache(storage);
    const restore = restored === undefined ? undefined : (restored?.attempt ?? null);
    const answer = await stub()
      .mailSql(units, { tenantId, contract, restore })
      .catch(fromOlderObject);
    if (answer.state === "OtherRelease") throw new OtherReleaseError();
    // Two first calls can be under way at once, with a restore between their answers.
    if (answer.state === "Done" && restored === undefined) restored = answer.restored ?? null;
    if (answer.state === "PutBack" || answer.restored?.attempt !== restored?.attempt) {
      stop?.();
      throw new PutBackError();
    }
    return answer.units;
  };
  return { call, restored: () => restored ?? undefined };
};

// Every job that shares the call counts it, and is marked when the call breaks.
export const callFor = async <Answer>(
  jobs: Iterable<MailJob>,
  call: () => Promise<Answer>,
): Promise<Answer> => {
  const started = Date.now();
  try {
    return await call();
  } catch (error) {
    for (const job of jobs) job.broken ??= { error };
    throw error;
  } finally {
    const tookMs = Date.now() - started;
    for (const job of jobs) {
      job.mailCalls += 1;
      job.tookMs.push(tookMs);
      job.slowestMailCallMs = Math.max(job.slowestMailCallMs, tookMs);
    }
  }
};

/** A call of a job to another method of the tenant object, which refuses the way `mailSql` does. */
export const askObject = <State extends string>(
  job: MailJob,
  ask: () => Promise<{ readonly state: State }>,
): Promise<State> =>
  callFor([job], async () => {
    const { state } = await ask().catch(fromOlderObject);
    if (state === "OtherRelease") throw new OtherReleaseError();
    if (state === "PutBack") throw new PutBackError();
    return state;
  });

// An empty call asks for the contract before the handler touches anything. A
// handler may swallow a broken call and report success, so the job fails for it.
export const runOverMail = async (
  job: MailJob,
  call: MailCall,
  handle: () => Promise<void>,
): Promise<void> => {
  await callFor([job], () => call([]));
  await running.run(job, handle).catch((error: unknown) => {
    if (job.broken === null) throw error;
  });
  if (job.broken !== null) throw job.broken.error;
};
