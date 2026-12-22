import { AsyncLocalStorage } from "node:async_hooks";
import { OtherReleaseError } from "../error-kind";
import type { MailCost } from "../log";
import type { MailUnit, MailUnitResult } from "../mail/mail-sql";
import type { TenantMail } from "../mail/tenant-mail";

export type MailSqlStub = Pick<DurableObjectStub<TenantMail>, "mailSql">;

export type MailCall = (units: MailUnit[]) => Promise<MailUnitResult[]>;

export interface MailJob extends MailCost {
  broken: { readonly error: unknown } | null;
}

export const newMailJob = (): MailJob => ({ mailCalls: 0, slowestMailCallMs: 0, broken: null });

const running = new AsyncLocalStorage<MailJob>();

export const currentMailJob = (): MailJob | undefined => running.getStore();

const PROBE_KEY = "probe";

// The runtime's words when the object's code has no such method yet.
const NO_MAIL_SQL = /does not implement the method "mailSql"/;

// Cloudflare may start a new sync object while the old one still runs a job. Only
// a storage access tells the old one so, by failing, so each call starts with one.
// The stub is new for each call, because a stub that failed once keeps failing.
export const mailCaller =
  (
    storage: Pick<DurableObjectStorage, "get">,
    stub: () => MailSqlStub,
    release: string,
  ): MailCall =>
  async (units) => {
    await storage.get(PROBE_KEY, { noCache: true });
    const answer = await stub()
      .mailSql(units, release)
      .catch((error: unknown) => {
        throw error instanceof Error && NO_MAIL_SQL.test(error.message)
          ? new OtherReleaseError()
          : error;
      });
    if (!Array.isArray(answer)) throw new OtherReleaseError();
    return answer;
  };

// Every job that shares the call counts it, and is marked when the call breaks.
export const callFor = async (
  jobs: Iterable<MailJob>,
  call: MailCall,
  units: MailUnit[],
): Promise<MailUnitResult[]> => {
  const started = Date.now();
  try {
    return await call(units);
  } catch (error) {
    for (const job of jobs) job.broken ??= { error };
    throw error;
  } finally {
    const tookMs = Date.now() - started;
    for (const job of jobs) {
      job.mailCalls += 1;
      job.slowestMailCallMs = Math.max(job.slowestMailCallMs, tookMs);
    }
  }
};

// An empty call asks for the release before the handler touches anything. A
// handler may swallow a broken call and report success, so the job fails for it.
export const runOverMail = async (
  job: MailJob,
  call: MailCall,
  handle: () => Promise<void>,
): Promise<void> => {
  await callFor([job], call, []);
  await running.run(job, handle).catch((error: unknown) => {
    if (job.broken === null) throw error;
  });
  if (job.broken !== null) throw job.broken.error;
};
