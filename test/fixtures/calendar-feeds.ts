import { Response } from "miniflare";

const event = (index: number, ...lines: string[]): string =>
  [
    "BEGIN:VEVENT",
    `UID:${index}@calendar.example`,
    "DTSTART:20261208T070000Z",
    "DTEND:20261208T080000Z",
    `SUMMARY:Ferry ${index}`,
    ...lines,
    "END:VEVENT",
    "",
  ].join("\r\n");

const events = (count: number, ...lines: string[]): string =>
  Array.from({ length: count }, (_, index) => event(index, ...lines)).join("");

const HEAD = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Example//Published Calendar//EN\r\n";
const calendar = (body: string): string => `${HEAD}${body}END:VCALENDAR\r\n`;

const zone = (index: number): string =>
  [
    "BEGIN:VTIMEZONE",
    `TZID:Zone ${index}`,
    "BEGIN:STANDARD",
    "DTSTART:19701025T030000",
    "TZOFFSETFROM:+0200",
    "TZOFFSETTO:+0100",
    "RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU",
    "END:STANDARD",
    "END:VTIMEZONE",
    "",
  ].join("\r\n");

const text = `DESCRIPTION:${"text ".repeat(1100)}`;

const FEEDS = {
  small: () => calendar(events(1)),
  zones: () =>
    calendar(Array.from({ length: 501 }, (_, index) => zone(index)).join("") + events(1)),
  birthdays: () => calendar(events(400, "RRULE:FREQ=YEARLY")),
  monthly: () => calendar(events(200, "RRULE:FREQ=MONTHLY;COUNT=2;BYDAY=2TU")),
  bytes: () => calendar(events(100, text)),
  events: () => calendar(events(1001)),
  weekly: () => calendar(events(201, "RRULE:FREQ=WEEKLY;COUNT=2")),
  weekdays: () => calendar(events(41, "RRULE:FREQ=WEEKLY;COUNT=2;BYDAY=MO,TU,W\r\n E,TH,FR")),
  mondays: () => calendar(events(201, "RRULE:FREQ=MONTHLY;COUNT=2;BYDAY=MO")),
  daily: () => calendar(events(29, "RRULE:FREQ=DAILY;COUNT=2")),
};

const read = new Set<string>();

/**
 * Made-up calendars, at `/<feed>/<secret>/basic.ics`. One at `/grown-<feed>/` holds one event the
 * first time it is read.
 */
export const calendarFeed = (url: URL): Response => {
  const name = url.pathname.split("/")[1] ?? "";
  const first = name.startsWith("grown-") && !read.has(name);
  read.add(name);
  const feed = first ? "small" : (name.replace("grown-", "") as keyof typeof FEEDS);
  return new Response(FEEDS[feed](), { headers: { "content-type": "text/calendar" } });
};
