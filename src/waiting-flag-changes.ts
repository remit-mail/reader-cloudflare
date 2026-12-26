import { builtAt } from "./commit";
import type { Env } from "./env";
import { errorKindOf } from "./error-kind";
import { log, withLogContext } from "./log";
import { TICK_INTERVAL_MS } from "./mail/scheduler-tick";
import { tenantMail } from "./stubs";

const MINUTE_MS = 60 * 1000;
const OLD_MS = 20 * MINUTE_MS;

interface GroupRow extends Record<string, SqlStorageValue> {
  readonly flag: string;
  readonly operation: string;
  readonly state: string;
  readonly waiting: number;
  readonly without_mail: number;
  readonly old: number;
  readonly oldest: number;
  readonly newest: number;
}

// `other` is the spam mark, which waits in the same table.
const GROUPS = `SELECT
    CASE flag_name WHEN '\\Seen' THEN 'read' WHEN '\\Flagged' THEN 'star' ELSE 'other' END AS flag,
    operation, state, count(*) AS waiting,
    sum(NOT EXISTS (SELECT 1 FROM message
      WHERE message.message_id = message_flag_push.message_id)) AS without_mail,
    sum(created_at < ?) AS old, min(created_at) AS oldest, max(created_at) AS newest
  FROM message_flag_push GROUP BY flag, operation, state ORDER BY flag, operation, state`;

/** The read and star changes that wait in one mail object, as numbers. It only reads. */
export const waitingFlagChanges = (sql: SqlStorage, now: number) => {
  const changes = sql
    .exec<GroupRow>(GROUPS, now - OLD_MS)
    .toArray()
    .map((row) => ({
      flag: row.flag,
      operation: row.operation,
      state: row.state,
      waiting: row.waiting,
      withoutMail: row.without_mail,
      olderThan20Minutes: row.old,
      oldestMinutes: Math.floor((now - row.oldest) / MINUTE_MS),
      newestMinutes: Math.floor((now - row.newest) / MINUTE_MS),
    }));
  const waiting = (flag: string): number =>
    changes.reduce((sum, change) => sum + (change.flag === flag ? change.waiting : 0), 0);
  return { read: waiting("read"), star: waiting("star"), other: waiting("other"), changes };
};

const countIn = (env: Env, tenantId: string): Promise<boolean> =>
  withLogContext({ tenantId }, () =>
    tenantMail(env, tenantId)
      .waitingFlagChanges()
      .then(
        (count) => {
          log.info("waiting read and star changes counted", {
            event: "flag-changes.counted",
            ...count,
          });
          return true;
        },
        (error: unknown) => {
          log.error("waiting read and star changes not counted", {
            event: "flag-changes.failed",
            errorKind: errorKindOf(error),
          });
          return false;
        },
      ),
  );

// Cloudflare gives a mail object that works up to 5 minutes to take a new release,
// so the count waits for the one tick between 10 and 15 minutes after the build.
const isCountTick = (now: number): boolean => Math.floor((now - builtAt) / TICK_INTERVAL_MS) === 2;

/** Logs once for each release what waits in every mail object, and how many objects are missing. */
export const logWaitingFlagChanges = async (
  env: Env,
  tenantIds: readonly string[],
  now: number,
): Promise<void> => {
  if (!isCountTick(now)) return;
  let counted = 0;
  for (const tenantId of tenantIds) if (await countIn(env, tenantId)) counted += 1;
  log.info("waiting read and star changes: all mail objects", {
    event: "flag-changes.total",
    mailObjects: tenantIds.length,
    counted,
    missing: tenantIds.length - counted,
  });
};
