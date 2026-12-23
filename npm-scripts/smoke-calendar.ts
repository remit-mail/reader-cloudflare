import {
  calendarDetailOperationsDeleteCalendar,
  calendarDetailOperationsGetCalendar,
  calendarDetailOperationsPutCalendarFeed,
  calendarEventOperationsCreateCalendarEvent,
  calendarEventOperationsListCalendarEvents,
  calendarOperationsCreateCalendar,
  calendarOperationsListCalendars,
  calendarOperationsRefreshCalendars,
} from "@remit/api-http-client";
import { CALENDAR_FEED_ROOT } from "../src/api/paths.ts";
import { must, succeeds } from "./dev-api.ts";

const PUBLISHED = "smoke-published";
const SUBSCRIBED = "smoke-subscribed";
const EVENT = {
  summary: "Smoke refresh",
  start: "2026-01-05T09:00:00+00:00",
  end: "2026-01-05T09:30:00+00:00",
};
// Together 39 s: the Worker gives up on a feed after 30 s.
const READS = 8;
const FIRST_WAIT_MS = 1_000;
const MAX_WAIT_MS = 8_000;

// A calendar takes its events and its feed address with it.
const removeCalendars = async (): Promise<void> => {
  const { items } = await must("smoke calendars", calendarOperationsListCalendars());
  for (const { calendarId, urlSegment } of items) {
    if (urlSegment !== PUBLISHED && urlSegment !== SUBSCRIBED) continue;
    await succeeds(
      `delete ${urlSegment}`,
      calendarDetailOperationsDeleteCalendar({ path: { calendarId } }),
    );
  }
};

const waitForRead = async (calendarId: string, requestedAt: number): Promise<void> => {
  for (let read = 0; read < READS; read++) {
    const waitMs = Math.min(FIRST_WAIT_MS * 2 ** read, MAX_WAIT_MS);
    await new Promise((resolve) => setTimeout(resolve, waitMs));
    const calendar = await must(
      "subscribed calendar",
      calendarDetailOperationsGetCalendar({ path: { calendarId } }),
    );
    if (calendar.subscriptionCheckedAt < requestedAt) continue;
    if (calendar.subscriptionError === "") return;
    throw new Error(`calendar refresh: ${calendar.subscriptionError}`);
  }
  throw new Error(`calendar refresh: the feed was not read again after ${READS} looks`);
};

/** Subscribes to a calendar that this Worker publishes itself, and has a refresh bring in its new event. */
export const checkCalendarRefresh = async (appUrl: string): Promise<void> => {
  await removeCalendars();
  const published = await must(
    "create published calendar",
    calendarOperationsCreateCalendar({ body: { displayName: PUBLISHED, urlSegment: PUBLISHED } }),
  );
  const { feedToken } = await must(
    "publish calendar",
    calendarDetailOperationsPutCalendarFeed({ path: { calendarId: published.calendarId } }),
  );
  const subscribed = await must(
    "subscribe to calendar",
    calendarOperationsCreateCalendar({
      body: {
        displayName: SUBSCRIBED,
        urlSegment: SUBSCRIBED,
        subscriptionUrl: new URL(`${CALENDAR_FEED_ROOT}${feedToken}.ics`, appUrl).href,
      },
    }),
  );
  await must(
    "change published calendar",
    calendarEventOperationsCreateCalendarEvent({
      body: { ...EVENT, calendarId: published.calendarId },
    }),
  );
  const { requestedAt } = await must("refresh calendars", calendarOperationsRefreshCalendars());
  await waitForRead(subscribed.calendarId, requestedAt);
  const { items } = await must(
    "subscribed events",
    calendarEventOperationsListCalendarEvents({
      query: { from: EVENT.start, to: EVENT.end, calendarId: [subscribed.calendarId] },
    }),
  );
  if (!items.some(({ summary }) => summary === EVENT.summary)) {
    throw new Error("calendar refresh: the new event is not in the subscribed calendar");
  }
  await removeCalendars();
  console.log("calendar refresh: ok");
};
