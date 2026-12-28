import { HANGING_FEED_ROOT } from "./api/paths";

// Longer than reader waits for a feed.
const HANGS_MS = 60_000;
const EMPTY_CALENDAR =
  "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//remit//dev//EN\r\nEND:VCALENDAR\r\n";

/** A feed for `smoke:dev` to subscribe to. It holds nothing, so anybody may read it. */
export const serveHangingFeed = async ({ pathname }: URL): Promise<Response> => {
  if (Date.now() >= Number.parseInt(pathname.slice(HANGING_FEED_ROOT.length), 10)) {
    await new Promise((resolve) => setTimeout(resolve, HANGS_MS));
  }
  return new Response(EMPTY_CALENDAR, { headers: { "content-type": "text/calendar" } });
};
