import { and, eq, lte } from "drizzle-orm";
import { openAppDb } from "./db/client";
import { calendarCollections, tenantAccountConfigs } from "./db/schema";
import type { Env } from "./env";
import { errorKindOf, messageOf } from "./error-kind";
import { log, withLogContext } from "./log";
import { tenantMail } from "./stubs";

const REFRESH_INTERVAL_MS = 15 * 60 * 1000;

// Feeds read at once. A feed takes several times its size, at most 10 MB, while it is
// parsed, and the mail objects that parse it can share one isolate's 128 MB.
const REFRESH_CONCURRENCY = 4;

interface DueCalendar {
  readonly tenantId: string;
  readonly calendarId: string;
}

const dueCalendars = (env: Env, now: number): Promise<DueCalendar[]> =>
  openAppDb(env.DB)
    .select({
      tenantId: tenantAccountConfigs.tenantId,
      calendarId: calendarCollections.calendarId,
    })
    .from(calendarCollections)
    .innerJoin(
      tenantAccountConfigs,
      eq(tenantAccountConfigs.accountConfigId, calendarCollections.accountConfigId),
    )
    .where(
      and(
        eq(calendarCollections.source, "Subscribed"),
        eq(calendarCollections.subscriptionEnabled, true),
        lte(calendarCollections.subscriptionCheckedAt, now - REFRESH_INTERVAL_MS),
      ),
    );

const failed = (error: unknown): void =>
  log.error("calendar refresh failed", {
    event: "calendar.refresh",
    outcome: "Failed",
    errorKind: errorKindOf(error),
    error: messageOf(error),
  });

const refresh = (env: Env, { tenantId, calendarId }: DueCalendar, now: number): Promise<void> => {
  const correlationId = `calendar-refresh:${calendarId}:${now}`;
  return withLogContext({ correlationId, tenantId, calendarId }, () => {
    const started = Date.now();
    return tenantMail(env, tenantId)
      .refreshCalendar(tenantId, calendarId, now, correlationId)
      .then((result) => {
        const level = result.outcome === "Refreshed" ? "info" : "warn";
        log[level]("calendar refresh", {
          event: "calendar.refresh",
          durationMs: Date.now() - started,
          ...result,
        });
      }, failed);
  });
};

/** Reads the subscribed calendars again that are due. Never rejects. */
export const refreshDueCalendars = async (env: Env, now: number): Promise<void> => {
  const due = await dueCalendars(env, now).catch((error: unknown) => {
    failed(error);
    return [];
  });
  const waiting = due.values();
  const readNext = async (): Promise<void> => {
    for (const calendar of waiting) await refresh(env, calendar, now);
  };
  await Promise.all(Array.from({ length: REFRESH_CONCURRENCY }, readNext));
};
