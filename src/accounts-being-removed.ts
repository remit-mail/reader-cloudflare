import { isNotNull, lt } from "drizzle-orm";
import { openAppDb } from "./db/client";
import { accountConfigs } from "./db/schema";
import type { MailEnv } from "./env";
import { errorKindOf } from "./error-kind";
import { log } from "./log";
import { TICK_INTERVAL_MS } from "./mail/scheduler-tick";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

// Reader sets `deletedAt` when the removal is asked, and deletes the row as its last step.
const count = async (env: MailEnv, now: number) => {
  const db = openAppDb(env.DB);
  return {
    accounts: await db.$count(accountConfigs, isNotNull(accountConfigs.deletedAt)),
    longerThanOneDay: await db.$count(accountConfigs, lt(accountConfigs.deletedAt, now - DAY_MS)),
  };
};

/** Logs on the first tick of each hour how many accounts are being removed. It only reads. */
export const logAccountsBeingRemoved = async (env: MailEnv, now: number): Promise<void> => {
  if (now % HOUR_MS >= TICK_INTERVAL_MS) return;
  await count(env, now).then(
    (counts) =>
      log.info("accounts being removed", { event: "account-removals.counted", ...counts }),
    (error: unknown) =>
      log.error("accounts being removed not counted", {
        event: "account-removals.failed",
        errorKind: errorKindOf(error),
      }),
  );
};
