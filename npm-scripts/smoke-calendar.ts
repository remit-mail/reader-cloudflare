import {
  calendarDetailOperationsDeleteCalendar,
  calendarDetailOperationsGetCalendar,
  calendarOperationsCreateCalendar,
  calendarOperationsListCalendars,
  calendarOperationsRefreshCalendars,
} from "@remit/api-http-client";

const URL_SEGMENT = "smoke-subscribed";
// Made-up events from a test of reader. The commit in the address keeps them the same.
const FEED_URL =
  "https://raw.githubusercontent.com/remit-mail/reader/53a667eb62f6c245a6fa7c699a26f5220bbf4a62/packages/calendar-service/src/feeds/google-secret-address.ics";
// The Worker gives up on a feed after 30 s.
const READ_WITHIN_MS = 40_000;
const FEED_HOST_FAULT = /the feed (answered HTTP \d+|could not be reached|did not answer)/;

const remove = (calendarId: string) =>
  calendarDetailOperationsDeleteCalendar({ path: { calendarId }, throwOnError: true });

const readSince = async (calendarId: string, requestedAt: number) => {
  const deadline = Date.now() + READ_WITHIN_MS;
  while (Date.now() < deadline) {
    const { data } = await calendarDetailOperationsGetCalendar({
      path: { calendarId },
      throwOnError: true,
    });
    if (data.subscriptionCheckedAt >= requestedAt) return data;
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  throw new Error(`calendar refresh: not read within ${READ_WITHIN_MS / 1000} s`);
};

const feedFault = async (): Promise<string> => {
  const { data: calendars } = await calendarOperationsListCalendars({ throwOnError: true });
  const leftover = calendars.items.find((item) => item.urlSegment === URL_SEGMENT);
  if (leftover) await remove(leftover.calendarId);

  const { data: calendar, error } = await calendarOperationsCreateCalendar({
    body: { displayName: "Smoke", urlSegment: URL_SEGMENT, subscriptionUrl: FEED_URL },
  });
  if (calendar === undefined) return error?.message ?? "subscribing got no answer";
  try {
    const { data } = await calendarOperationsRefreshCalendars({ throwOnError: true });
    return (await readSince(calendar.calendarId, data.requestedAt)).subscriptionError;
  } finally {
    await remove(calendar.calendarId);
  }
};

/** Has the Worker read a subscribed calendar again. An outage of the feed's host proves nothing and fails nothing. */
export const checkCalendarRefresh = async (): Promise<void> => {
  const fault = await feedFault();
  if (fault === "") console.log("calendar refresh: ok");
  else if (FEED_HOST_FAULT.test(fault)) console.log(`calendar refresh: NOT PROVEN, ${fault}`);
  else throw new Error(`calendar refresh: ${fault}`);
};
