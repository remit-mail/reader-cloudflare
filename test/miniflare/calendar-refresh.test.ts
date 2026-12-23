import { runInDurableObject } from "cloudflare:test";
import { env as testEnv } from "cloudflare:workers";
import type { CalendarListResponse, CalendarResponse } from "@remit/api-openapi-types";
import { afterEach, expect, it, vi } from "vitest";
import type { Env } from "../../src/env";
import worker from "../../src/index";
import type { TenantMail } from "../../src/mail/tenant-mail";
import type { QueueEnvelope } from "../../src/queue/routing";

const ORIGIN = "http://localhost";
const SECRET = "private-stand-in";
const WEEK = "from=2026-12-07T00:00:00Z&to=2026-12-14T00:00:00Z";

const bindings = testEnv as unknown as Env;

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

const logged = () =>
  consoleSpies.flatMap((spy) => spy.mock.calls.map((line) => JSON.stringify(line)));

afterEach(() => vi.unstubAllGlobals());

/** A signed-in person, with what the Worker puts on the queue for them. */
const person = async (email: string) => {
  const queued: QueueEnvelope[] = [];
  let mailObject: DurableObjectStub<TenantMail> | undefined;
  const env = {
    ...bindings,
    ACCESS_DEV_IDENTITY: email,
    OPERATOR_EMAILS: "",
    TENANT_RATE_LIMIT: { limit: async () => ({ success: true }) },
    TENANT_MAIL: {
      idFromName: (name: string) => bindings.TENANT_MAIL.idFromName(name),
      get: (id: DurableObjectId) => {
        mailObject = bindings.TENANT_MAIL.get(id);
        return mailObject;
      },
    },
  } as unknown as Env;
  const call = async (method: string, path: string, body?: object): Promise<Response> => {
    const sent = body === undefined ? undefined : JSON.stringify(body);
    return worker.fetch(
      new Request(`${ORIGIN}/api${path}`, {
        method,
        ...(sent !== undefined && {
          headers: { "content-type": "application/json", "content-length": String(sent.length) },
          body: sent,
        }),
      }),
      env,
    );
  };
  await call("GET", "/calendars");
  if (mailObject === undefined) throw new Error("no mail object was opened");
  await runInDurableObject(mailObject, (object: TenantMail) => {
    const own = (object as unknown as { env: Env }).env;
    Object.assign(own, {
      FANOUT_QUEUE: { send: async (envelope: QueueEnvelope) => void queued.push(envelope) },
    });
  });
  return {
    queued,
    subscribe: async (feed: string): Promise<CalendarResponse> => {
      const response = await call("POST", "/calendars", {
        displayName: feed,
        urlSegment: feed,
        subscriptionUrl: addressOf(feed),
      });
      expect(response.status).toBe(200);
      return response.json();
    },
    refresh: async (): Promise<number> => {
      const response = await call("POST", "/calendars/refresh");
      expect(response.status).toBe(202);
      return (await response.json<{ requestedAt: number }>()).requestedAt;
    },
    calendars: async () =>
      (await (await call("GET", "/calendars")).json<CalendarListResponse>()).items,
    summaries: async () =>
      (
        await (
          await call("GET", `/calendar-events?${WEEK}`)
        ).json<{
          items: { summary: string }[];
        }>()
      ).items.map(({ summary }) => summary),
  };
};

const hangingFeed = () => Promise.withResolvers<Response>();

it("shows a changed feed while another hangs, with nothing on the queue others wait in", async () => {
  const reader = await person("subscriber@remit.test");
  const neighbour = await person("neighbour@remit.test");
  const hanging = hangingFeed();
  let summary = "Ferry crossing";
  let hangs = false;
  vi.stubGlobal("fetch", async (address: string) =>
    hangs && address === addressOf("hanging") ? hanging.promise : new Response(calendar(summary)),
  );
  await reader.subscribe("hanging");
  await reader.subscribe("changing");
  await neighbour.subscribe("neighbour");
  hangs = true;
  summary = "Ferry crossing, one hour later";

  const requestedAt = await reader.refresh();
  await neighbour.refresh();

  await vi.waitFor(async () => {
    expect(await reader.summaries()).toContain(summary);
    expect(await neighbour.summaries()).toEqual([summary]);
  }, 10_000);
  hanging.reject(new DOMException(`cut off at ${addressOf("hanging")}`, "TimeoutError"));
  await vi.waitFor(async () => {
    const read = (await reader.calendars()).filter(({ source }) => source === "Subscribed");
    expect(read.every((one) => (one.subscriptionCheckedAt ?? 0) >= requestedAt)).toBe(true);
  }, 10_000);
  expect([...reader.queued, ...neighbour.queued]).toEqual([]);
  expect(logged().filter((line) => line.includes(SECRET))).toEqual([]);
}, 30_000);

it("reads a feed once more for all looks that come in while it is read", async () => {
  const { subscribe, refresh, calendars } = await person("two-screens@remit.test");
  const first = hangingFeed();
  const read = vi.fn(async () => new Response(calendar("Ferry crossing")));
  vi.stubGlobal("fetch", read);
  await subscribe("shared");
  read.mockClear();
  read.mockImplementationOnce(() => first.promise);

  await refresh();
  await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));
  await refresh();
  const lastLook = await refresh();
  first.resolve(new Response(calendar("Ferry crossing")));

  await vi.waitFor(async () => {
    const shared = (await calendars()).find(({ source }) => source === "Subscribed");
    expect(shared?.subscriptionCheckedAt).toBeGreaterThanOrEqual(lastLook);
  }, 10_000);
  expect(read).toHaveBeenCalledTimes(2);
});

it("reads a subscribed calendar again only when it changed", async () => {
  const { subscribe, refresh, calendars, summaries } = await person("once-read@remit.test");
  let feed = calendar("Ferry crossing");
  vi.stubGlobal("fetch", async () => new Response(feed));
  const { calendarId } = await subscribe("unchanged");
  const refreshed = async () => {
    const requestedAt = await refresh();
    await vi.waitFor(async () => {
      const read = (await calendars()).find((one) => one.calendarId === calendarId);
      expect(read?.subscriptionCheckedAt).toBeGreaterThanOrEqual(requestedAt);
    }, 10_000);
  };
  await refreshed();
  expect(await summaries()).toEqual(["Ferry crossing"]);
  // Reading the feed in full would put the event back.
  await bindings.DB.batch(
    ["calendar_event_index", "calendar_object"].map((table) =>
      bindings.DB.prepare(`DELETE FROM ${table} WHERE calendar_id = ?`).bind(calendarId),
    ),
  );

  feed = calendar("Ferry crossing", "20261202T000000Z");
  await refreshed();
  expect(await summaries()).toEqual([]);

  feed = calendar("Ferry crossing, one hour later");
  await refreshed();
  expect(await summaries()).toEqual(["Ferry crossing, one hour later"]);
}, 30_000);
