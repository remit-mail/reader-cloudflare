import type { RemitClient } from "@remit/backend/client";
import { type CalendarFeedWrite, refreshCalendarSubscription } from "@remit/calendar-service";
import { type ErrorKind, errorKindOf } from "../error-kind";

export type CalendarRefresh =
  | ({ readonly outcome: "Refreshed" } & CalendarFeedWrite)
  | { readonly outcome: "Unreadable" }
  | { readonly outcome: "Failed"; readonly errorKind: ErrorKind };

// The address is the password to the calendar and a feed can repeat its own, so no
// reason or error text leaves here. The owner reads the reason on the calendar.
export const refreshCalendar = (
  { calendarCollection, calendarStore }: Pick<RemitClient, "calendarCollection" | "calendarStore">,
  accountConfigId: string,
  calendarId: string,
  now: number,
): Promise<CalendarRefresh> =>
  calendarCollection
    .get(accountConfigId, calendarId)
    .then((calendar) => refreshCalendarSubscription(calendarStore, calendar, now))
    .then(
      (refresh): CalendarRefresh =>
        refresh.ok ? { outcome: "Refreshed", ...refresh.value } : { outcome: "Unreadable" },
      (error: unknown): CalendarRefresh => ({ outcome: "Failed", errorKind: errorKindOf(error) }),
    );
