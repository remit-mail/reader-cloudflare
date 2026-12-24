import { env as testEnv } from "cloudflare:workers";
import type { CalendarListResponse, CalendarResponse } from "@remit/api-openapi-types";
import { afterEach, expect, it, vi } from "vitest";
import { CALENDAR_SECOND_DELIVERY_SECONDS } from "../../src/api/host-limits";
import type { Env } from "../../src/env";
import type { QueueEnvelope } from "../../src/queue/routing";
import { personWith } from "../fixtures/person";

const env = testEnv as unknown as Env;

const SECRET = "private-stand-in";
const WEEK = "from=2026-12-07T00:00:00Z&to=2026-12-14T00:00:00Z";
const TRACE = "https://cloudflare.com/cdn-cgi/trace";

const addressOf = (feed: string) => `https://calendar.example/${feed}/${SECRET}/basic.ics`;

const calendar = (summary: string, stamp = "20261201T000000Z") =>
  [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Example//Published Calendar//EN",
    "BEGIN:VEVENT",
    "UID:ferry@calendar.example",
    `DTSTAMP:${stamp}`,
    "DTSTART:20261208T070000Z",
    "DTEND:20261208T080000Z",
    `SUMMARY:${summary}`,
    "END:VEVENT",
    "END:VCALENDAR",
    "",
  ].join("\r\n");

const consoleSpies = (["debug", "info", "warn", "error"] as const).map((level) =>
  vi.spyOn(console, level).mockImplementation(() => {}),
);

const logged = () => consoleSpies.flatMap((spy) => spy.mock.calls.map(([line]) => String(line)));

afterEach(() => {
  vi.unstubAllGlobals();
  for (const spy of consoleSpies) spy.mockClear();
});

/** Answers each read of a feed with `read`, and counts the reads. */
const serveFeeds = (read: (address: string) => Response | Promise<Response>) => {
  const feeds = vi.fn(async (address: string) => read(address));
  vi.stubGlobal("fetch", async (address: string) =>
    address === TRACE ? new Response("colo=AMS\n") : feeds(address),
  );
  return feeds;
};

const subscriberOf = async (tenantId: string, ...feeds: string[]) => {
  const person = await personWith(tenantId);
  const { api, jobs } = person;
  for (const feed of feeds) {
    const response = await api("POST", "/calendars", {
      displayName: feed,
      urlSegment: feed,
      subscriptionUrl: addressOf(feed),
    });
    expect(response.status).toBe(200);
  }
  const subscribed = async (): Promise<CalendarResponse[]> =>
    (await (await api("GET", "/calendars")).json<CalendarListResponse>()).items.filter(
      ({ source }) => source === "Subscribed",
    );
  return {
    ...person,
    /** Asks for a refresh, and takes the job it put on the queue. */
    refresh: async (): Promise<QueueEnvelope> => {
      expect((await api("POST", "/calendars/refresh")).status).toBe(202);
      const [job, ...others] = jobs.splice(0);
      if (job === undefined) throw new Error("the refresh queued no job");
      expect(others).toEqual([]);
      return job;
    },
    subscribed,
    summaries: async () =>
      (
        await (
          await api("GET", `/calendar-events?${WEEK}`)
        ).json<{ items: { summary: string }[] }>()
      ).items.map(({ summary }) => summary),
  };
};

it("queues a refresh in the request, with ids and nothing of the calendar", async () => {
  serveFeeds(() => new Response(calendar("Ferry crossing")));
  const { accountConfigId, refresh } = await subscriberOf("asks-for-refresh", "one", "two");

  const { event } = await refresh();

  expect(event).toEqual({
    type: "CalendarRefresh",
    accountConfigId,
    requestedAt: expect.any(Number),
  });
});

it("answers with an error when the refresh can't be queued", async () => {
  serveFeeds(() => new Response(calendar("Ferry crossing")));
  const { api, inObject } = await subscriberOf("queue-refuses", "one");
  await inObject((stores) => {
    Object.assign((stores as unknown as { env: object }).env, {
      CALENDAR_QUEUE: { send: () => Promise.reject(new Error("the queue is down")) },
    });
  });

  expect((await api("POST", "/calendars/refresh")).status).toBe(500);
});

it("shows a changed feed and ends the delivery while another feed of the same person hangs", async () => {
  let summary = "Ferry crossing";
  let hangs = false;
  const hanging = Promise.withResolvers<Response>();
  serveFeeds((address) =>
    hangs && address === addressOf("hanging") ? hanging.promise : new Response(calendar(summary)),
  );
  const reader = await subscriberOf("one-feed-hangs", "hanging", "changing");
  hangs = true;
  summary = "Ferry crossing, one hour later";
  const job = await reader.refresh();
  const delivered = reader.deliver(job);

  await vi.waitFor(async () => expect(await reader.summaries()).toContain(summary), 10_000);

  // Nobody else's refresh starts before the delivery ends.
  expect(reader.retries).toEqual([[{ delaySeconds: CALENDAR_SECOND_DELIVERY_SECONDS }]]);

  hanging.reject(new DOMException(`cut off at ${addressOf("hanging")}`, "TimeoutError"));
  await delivered;
  expect(await reader.deliver(job, 2)).toBe("Acked");
  expect(
    (await reader.subscribed()).map(({ subscriptionError }) => subscriptionError).sort(),
  ).toEqual(["", expect.stringContaining("did not answer")]);
  expect(logged().filter((line) => line.includes(SECRET))).toEqual([]);
}, 30_000);

it("does in the second delivery what a run that was cut off left, and reads nothing in a third", async () => {
  let summary = "Ferry crossing";
  const feeds = serveFeeds(() => new Response(calendar(summary)));
  const { deliver, jobsEnv, refresh, summaries } = await subscriberOf("cut-off", "one");
  summary = "Ferry crossing, one hour later";
  const job = await refresh();
  const { SELF } = jobsEnv;
  Object.assign(jobsEnv, { SELF: { fetch: () => Promise.reject(new Error("the run ended")) } });
  await deliver(job, 1);
  expect(await summaries()).toEqual(["Ferry crossing"]);

  Object.assign(jobsEnv, { SELF });
  expect(await deliver(job, 2)).toBe("Acked");

  expect(await summaries()).toEqual([summary]);
  feeds.mockClear();
  expect(await deliver(job, 3)).toBe("Acked");
  expect(feeds).not.toHaveBeenCalled();
});

it("stores a feed once when the same job runs twice at the same moment", async () => {
  let summary = "Ferry crossing";
  serveFeeds(() => new Response(calendar(summary)));
  const { deliver, refresh, subscribed, summaries } = await subscriberOf("twice-at-once", "one");
  summary = "Ferry crossing, one hour later";
  const job = await refresh();

  await Promise.all([deliver(job, 1), deliver(job, 2)]);

  expect(await deliver(job, 3)).toBe("Acked");
  expect(await summaries()).toEqual([summary]);
  expect((await subscribed()).map(({ subscriptionError }) => subscriptionError)).toEqual([""]);
});

it("names the calendar in the log when it can't be stored, and nothing a feed says", async () => {
  let summary = "Ferry crossing";
  serveFeeds(() => new Response(calendar(summary)));
  const { deliver, refresh, subscribed } = await subscriberOf("not-stored", "one");
  const [one] = await subscribed();
  summary = `Ferry crossing ${SECRET}`;
  const job = await refresh();
  await env.DB.exec(
    "CREATE TRIGGER no_storing BEFORE INSERT ON calendar_event_index BEGIN SELECT RAISE(ABORT, 'no storing'); END",
  );

  await deliver(job).finally(() => env.DB.exec("DROP TRIGGER no_storing"));

  expect(logged().filter((line) => line.includes("could not be stored"))).toEqual([
    expect.stringContaining(`Calendar ${one?.calendarId} could not be stored`),
  ]);
  expect(logged().join()).toContain('"errorKind":"storage"');
  expect(logged().filter((line) => line.includes(SECRET))).toEqual([]);
  expect(await deliver(job, 2)).toBe("Acked");
});

it("reads a subscribed calendar again only when it changed", async () => {
  let feed = calendar("Ferry crossing");
  serveFeeds(() => new Response(feed));
  const { deliver, refresh, subscribed, summaries } = await subscriberOf("once-read", "unchanged");
  const refreshed = async () => void (await deliver(await refresh()));
  await refreshed();
  expect(await summaries()).toEqual(["Ferry crossing"]);
  const [unchanged] = await subscribed();
  // Reading the feed in full would put the event back.
  await env.DB.batch(
    ["calendar_event_index", "calendar_object"].map((table) =>
      env.DB.prepare(`DELETE FROM ${table} WHERE calendar_id = ?`).bind(unchanged?.calendarId),
    ),
  );

  feed = calendar("Ferry crossing", "20261202T000000Z");
  await refreshed();
  expect(await summaries()).toEqual([]);

  feed = calendar("Ferry crossing, one hour later");
  await refreshed();
  expect(await summaries()).toEqual(["Ferry crossing, one hour later"]);
}, 30_000);
