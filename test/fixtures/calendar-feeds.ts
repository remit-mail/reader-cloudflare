import { Response } from "miniflare";
import { CALENDAR_FEED_MAX_BYTES } from "../../src/api/host-limits.ts";

const FEED = [
  "BEGIN:VCALENDAR",
  "VERSION:2.0",
  "PRODID:-//Example//Published Calendar//EN",
  "BEGIN:VEVENT",
  "UID:ferry@calendar.example",
  "DTSTART:20261208T070000Z",
  "DTEND:20261208T080000Z",
  "SUMMARY:Ferry",
  "END:VEVENT",
  "END:VCALENDAR",
  "",
].join("\r\n");

const read = new Set<string>();

/** A made-up calendar. `/large/` is over the limit, and `/grown/` is from its second read on. */
export const calendarFeed = ({ pathname }: URL): Response => {
  const large = pathname.startsWith("/large/") || read.has(pathname);
  if (pathname.startsWith("/grown/")) read.add(pathname);
  return new Response(large ? FEED.padEnd(CALENDAR_FEED_MAX_BYTES + 1) : FEED, {
    headers: { "content-type": "text/calendar" },
  });
};
