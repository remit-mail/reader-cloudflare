import { and, asc, eq, lte } from "drizzle-orm";
import { openAppDb } from "./db/client";
import { calendarCollections, tenantAccountConfigs } from "./db/schema";
import type { Env } from "./env";
import { errorKindOf } from "./error-kind";
import { log, withLogContext } from "./log";
import { tenantMail } from "./stubs";

const REFRESH_INTERVAL_MS = 15 * 60 * 1000;

// Feeds read at once. A feed takes several times its size, at most 10 MB, while it is
// parsed, and the mail objects that parse it can share one isolate's 128 MB.
const REFRESH_CONCURRENCY = 4;

// Reader gives a feed 30 s, so 32 feeds that all hang take 4 minutes: less than a tick.
const REFRESHES_PER_TICK = 32;

interface DueCalendar {
  readonly tenantId: string;
  readonly calendarId: string;
}

const isDue = (now: number) =>
  and(
    eq(calendarCollections.source, "Subscribed"),
    eq(calendarCollections.subscriptionEnabled, true),
    lte(calendarCollections.subscriptionCheckedAt, now - REFRESH_INTERVAL_MS),
  );

const longestWaiting = (env: Env, now: number): Promise<DueCalendar[]> =>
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
    .where(isDue(now))
    .orderBy(asc(calendarCollections.subscriptionCheckedAt))
    .limit(REFRESHES_PER_TICK);

// One statement checks and marks the calendar, so of two ticks that overlap only one
// reads the feed, and a calendar paused or removed while it waited is left alone.
const claim = async (env: Env, calendarId: string, now: number): Promise<boolean> => {
  const claimed = await openAppDb(env.DB)
    .update(calendarCollections)
    .set({ subscriptionCheckedAt: now })
    .where(and(eq(calendarCollections.calendarId, calendarId), isDue(now)))
    .returning({ calendarId: calendarCollections.calendarId });
  return claimed.length > 0;
};

const read = async (
  env: Env,
  { tenantId, calendarId }: DueCalendar,
  now: number,
  correlationId: string,
): Promise<void> => {
  if (!(await claim(env, calendarId, now))) return;
  const started = Date.now();
  const refresh = await tenantMail(env, tenantId).refreshCalendar(
    tenantId,
    calendarId,
    now,
    correlationId,
  );
  const fields = { event: "calendar.refresh", durationMs: Date.now() - started };
  if (!refresh.ok) {
    log.warn("calendar refresh", { ...fields, outcome: "Unreadable" });
    return;
  }
  const { paused, written, unchanged, removed, skipped } = refresh.value;
  log.info("calendar refresh", {
    ...fields,
    outcome: paused ? "Outdated" : "Refreshed",
    written,
    unchanged,
    removed,
    skipped,
  });
};

// The address is the password to the calendar and a feed can repeat its own, so no
// reason or error text is logged. The owner reads the reason on the calendar.
const failed = (error: unknown): void =>
  log.error("calendar refresh", {
    event: "calendar.refresh",
    outcome: "Failed",
    errorKind: errorKindOf(error),
  });

/** Reads the subscribed calendars again that are due, longest waiting first. Never rejects. */
export const refreshDueCalendars = async (env: Env, now: number): Promise<void> => {
  const due = await longestWaiting(env, now).catch((error: unknown) => {
    failed(error);
    return [];
  });
  const waiting = due.values();
  const readNext = async (): Promise<void> => {
    for (const calendar of waiting) {
      const { tenantId, calendarId } = calendar;
      const correlationId = `calendar-refresh:${calendarId}:${now}`;
      await withLogContext({ correlationId, tenantId, calendarId }, () =>
        read(env, calendar, now, correlationId).catch(failed),
      );
    }
  };
  await Promise.all(Array.from({ length: REFRESH_CONCURRENCY }, readNext));
};
