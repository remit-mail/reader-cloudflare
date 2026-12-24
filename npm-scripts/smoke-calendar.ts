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
import { CALENDAR_FEED_ROOT, HANGING_FEED_ROOT } from "../src/api/paths.ts";
import { must, succeeds } from "./dev-api.ts";

const PUBLISHED = "smoke-published";
const SUBSCRIBED = "smoke-subscribed";
const HANGING = "smoke-hanging";
const DAY = { from: "2026-01-05T00:00:00+00:00", to: "2026-01-06T00:00:00+00:00" };
const LOOK_EVERY_MS = 500;
// The jobs Worker gives up on a feed after 30 s.
const SHOWN_WITHIN_MS = 47_000;
// As long as the app looks, and less than a feed may hang: a job that waits behind one fails here.
const SHOWN_IN_THE_APP_MS = 10_000;
const HANGS_AFTER_MS = 5_000;
// Long enough for the second delivery, which starts after 60 s and waits for the feed once more.
const GIVEN_UP_WITHIN_MS = 100_000;

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// A calendar takes its events and its feed address with it.
const removeCalendars = async (): Promise<void> => {
  const { items } = await must("smoke calendars", calendarOperationsListCalendars());
  for (const { calendarId, urlSegment } of items) {
    if (![PUBLISHED, SUBSCRIBED, HANGING].includes(urlSegment)) continue;
    await succeeds(
      `delete ${urlSegment}`,
      calendarDetailOperationsDeleteCalendar({ path: { calendarId } }),
    );
  }
};

const subscribe = (urlSegment: string, subscriptionUrl: string) =>
  must(
    `subscribe to ${urlSegment}`,
    calendarOperationsCreateCalendar({
      body: { displayName: urlSegment, urlSegment, subscriptionUrl },
    }),
  );

/** Adds an event to the published calendar, asks for a refresh, and waits until the other shows it. */
const shows = async (
  what: string,
  publishedId: string,
  subscribedId: string,
  withinMs: number,
): Promise<void> => {
  const summary = `Smoke refresh, ${what}`;
  await must(
    "change published calendar",
    calendarEventOperationsCreateCalendarEvent({
      body: {
        calendarId: publishedId,
        summary,
        start: "2026-01-05T09:00:00+00:00",
        end: "2026-01-05T09:30:00+00:00",
      },
    }),
  );
  const asked = Date.now();
  await must("refresh calendars", calendarOperationsRefreshCalendars());
  for (;;) {
    const { items } = await must(
      "subscribed events",
      calendarEventOperationsListCalendarEvents({ query: { ...DAY, calendarId: [subscribedId] } }),
    );
    const tookMs = Date.now() - asked;
    if (items.some((event) => event.summary === summary)) {
      console.log(`calendar refresh: ${what}: ok in ${tookMs}ms`);
      return;
    }
    if (tookMs > withinMs) {
      const calendar = await must(
        "subscribed calendar",
        calendarDetailOperationsGetCalendar({ path: { calendarId: subscribedId } }),
      );
      throw new Error(`calendar refresh: ${what}: not shown, "${calendar.subscriptionError}"`);
    }
    await wait(LOOK_EVERY_MS);
  }
};

/** Logs when the refresh gave up on a feed. Well under 60 s means that its first delivery did it. */
const givesUp = async (calendarId: string, since: number): Promise<void> => {
  for (;;) {
    const { subscriptionError } = await must(
      "hanging calendar",
      calendarDetailOperationsGetCalendar({ path: { calendarId } }),
    );
    const tookMs = Date.now() - since;
    if (subscriptionError) {
      console.log(`calendar refresh: gave up on the feed that hangs: ok in ${tookMs}ms`);
      return;
    }
    if (tookMs > GIVEN_UP_WITHIN_MS)
      throw new Error("calendar refresh: never gave up on the feed that hangs");
    await wait(LOOK_EVERY_MS);
  }
};

/**
 * Subscribes to a calendar that this Worker publishes itself, and has a refresh bring in each change.
 * Then does it again beside a feed that hangs: in the job that waits for that feed, and in the next
 * job, which starts while the first is still running.
 */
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
  const feed = new URL(`${CALENDAR_FEED_ROOT}${feedToken}.ics`, appUrl).href;
  const subscribed = await subscribe(SUBSCRIBED, feed);
  const shown = (what: string, withinMs: number) =>
    shows(what, published.calendarId, subscribed.calendarId, withinMs);
  await shown("a change", SHOWN_WITHIN_MS);

  const hangsFrom = Date.now() + HANGS_AFTER_MS;
  const hanging = await subscribe(
    HANGING,
    new URL(`${HANGING_FEED_ROOT}${hangsFrom}.ics`, appUrl).href,
  );
  await wait(hangsFrom - Date.now());
  const asked = Date.now();
  await shown("beside a feed that hangs", SHOWN_WITHIN_MS);
  await shown("in the next job, while that feed still hangs", SHOWN_IN_THE_APP_MS);
  await givesUp(hanging.calendarId, asked);
  await removeCalendars();
};
