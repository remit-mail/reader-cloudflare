import type { SchedulerTickResult } from "@remit/imap-worker/scheduler-tick";
import { logAccountsBeingRemoved } from "./accounts-being-removed";
import { openAppDb, withD1Meter } from "./db/client";
import { tenantKeys } from "./db/schema";
import type { MailEnv } from "./env";
import { errorKindOf, messageOf } from "./error-kind";
import { log, withLogContext } from "./log";

/** The Worker whose timer started a tick. Only the jobs Worker has one, and the other is its way back. */
export type TickedBy = "AppWorker" | "JobsWorker";

export type TickTenant = (
  tenantId: string,
  now: number,
  correlationId: string,
) => Promise<SchedulerTickResult>;

/** Everybody who has a mail database. */
const tenantsOf = async (env: MailEnv): Promise<readonly string[]> => {
  const rows = await openAppDb(env.DB)
    .selectDistinct({ tenantId: tenantKeys.tenantId })
    .from(tenantKeys);
  return rows.map((row) => row.tenantId);
};

const ticked = (durationMs: number, result: SchedulerTickResult): void =>
  log.info("scheduler tick", { event: "scheduler.tick", outcome: "Ticked", durationMs, ...result });

const failed = (durationMs: number, error: unknown): void =>
  log.error("scheduler tick failed", {
    event: "scheduler.tick",
    outcome: "Failed",
    durationMs,
    errorKind: errorKindOf(error),
    error: messageOf(error),
  });

/** Ticks everybody, one after the other. Somebody whose tick fails keeps nobody else from theirs. */
export const tickEveryTenant = async (
  env: MailEnv,
  now: number,
  tickedBy: TickedBy,
  tick: TickTenant,
): Promise<void> => {
  for (const tenantId of await tenantsOf(env)) {
    const correlationId = crypto.randomUUID();
    await withLogContext({ correlationId, tenantId, tickedBy }, () => {
      const started = Date.now();
      return withD1Meter(() => tick(tenantId, now, correlationId)).then(
        (result) => ticked(Date.now() - started, result),
        (error: unknown) => failed(Date.now() - started, error),
      );
    });
  }
  await logAccountsBeingRemoved(env, now);
};
