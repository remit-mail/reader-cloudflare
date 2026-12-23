import { env as testEnv } from "cloudflare:workers";
import type { CalendarListResponse } from "@remit/api-openapi-types";
import { expect, it, vi } from "vitest";
import type { Env } from "../../src/env";
import worker from "../../src/index";
import { CalendarFeedTurns, calendarFeedLimit } from "../../src/mail/calendar-feed-limit";

const SECRET = "private-stand-in";
const TOO_LARGE = "this calendar is too large for now";
const LARGE = ["bytes", "events", "weekly", "weekdays", "mondays", "daily"];
const bindings = testEnv as unknown as Env;

const addressOf = (feed: string) => `https://calendar.example/${feed}/${SECRET}/basic.ics`;

const consoleSpies = (["debug", "info", "warn", "error"] as const).map((level) =>
  vi.spyOn(console, level).mockImplementation(() => {}),
);

const logged = () =>
  consoleSpies.flatMap((spy) => spy.mock.calls.map((line) => JSON.stringify(line)));

const person = (email: string) => {
  const env = {
    ...bindings,
    ACCESS_DEV_IDENTITY: email,
    OPERATOR_EMAILS: "",
    TENANT_RATE_LIMIT: { limit: async () => ({ success: true }) },
  } as unknown as Env;
  const call = (method: string, path: string, body?: object): Promise<Response> => {
    const sent = body && JSON.stringify(body);
    return worker.fetch(
      new Request(`http://localhost/api${path}`, {
        method,
        ...(sent && {
          headers: { "content-type": "application/json", "content-length": String(sent.length) },
          body: sent,
        }),
      }),
      env,
    );
  };
  return {
    subscribe: (feed: string) =>
      call("POST", "/calendars", {
        displayName: feed,
        urlSegment: feed,
        subscriptionUrl: addressOf(feed),
      }),
    subscribed: async () =>
      (await (await call("GET", "/calendars")).json<CalendarListResponse>()).items.filter(
        ({ source }) => source === "Subscribed",
      ),
    refresh: async () =>
      (await (await call("POST", "/calendars/refresh")).json<{ requestedAt: number }>())
        .requestedAt,
    events: async () =>
      (
        await (
          await call("GET", "/calendar-events?from=2026-12-07T00:00:00Z&to=2026-12-14T00:00:00Z")
        ).json<{ items: object[] }>()
      ).items,
  };
};

it("refuses to add a calendar over a limit", async () => {
  const { subscribe, subscribed } = person("adds@remit.test");

  for (const feed of LARGE) {
    const refused = await subscribe(feed);
    expect(refused.status, feed).toBe(400);
    expect((await refused.json<{ message: string }>()).message, feed).toBe(
      `the calendar was not created: ${TOO_LARGE}`,
    );
  }

  expect(await subscribed()).toEqual([]);
  for (const feed of ["zones", "birthdays", "monthly"]) {
    expect((await subscribe(feed)).status, feed).toBe(200);
  }
  expect(logged().filter((line) => line.includes(SECRET))).toEqual([]);
}, 30_000);

it("keeps the events of a calendar that grew over a limit, and says why it was not read", async () => {
  const { subscribe, subscribed, refresh, events } = person("refreshes@remit.test");
  const added = await Promise.all(
    [...LARGE.map((feed) => `grown-${feed}`), "small"].map((feed) => subscribe(feed)),
  );
  expect(added.map(({ status }) => status)).toEqual(added.map(() => 200));

  const requestedAt = await refresh();

  await vi.waitFor(async () => {
    const read = await subscribed();
    expect(read.every((one) => (one.subscriptionCheckedAt ?? 0) >= requestedAt)).toBe(true);
  }, 20_000);
  for (const { displayName, subscriptionError } of await subscribed()) {
    expect(subscriptionError, displayName).toBe(displayName === "small" ? "" : TOO_LARGE);
  }
  expect(await events()).toHaveLength(added.length);
  expect(logged().filter((line) => line.includes(SECRET))).toEqual([]);
}, 30_000);

it("stops reading once a feed is over a limit", async () => {
  let sent = 0;
  let stopped = false;
  const endless = new ReadableStream<Uint8Array>({
    pull(controller) {
      sent += 100_000;
      controller.enqueue(new Uint8Array(100_000).fill(65));
    },
    cancel() {
      stopped = true;
    },
  });

  await expect(new Response(endless.pipeThrough(calendarFeedLimit())).text()).rejects.toThrow(
    TOO_LARGE,
  );

  expect(stopped).toBe(true);
  expect(sent).toBeLessThan(1_000_000);
});

it("hands a feed over once the one before it is stored", async () => {
  const turns = new CalendarFeedTurns();
  const read = async () =>
    (await fetch(addressOf("small"), { headers: { accept: "text/calendar" } })).text();
  const firstRead = Promise.withResolvers<void>();
  const firstStored = Promise.withResolvers<void>();
  const steps: string[] = [];

  const first = turns.run(async () => {
    await read();
    firstRead.resolve();
    await firstStored.promise;
    steps.push("first stored");
  });
  await firstRead.promise;
  const second = turns.run(async () => {
    await read();
    steps.push("second read");
  });
  await new Promise((resolve) => setTimeout(resolve, 200));
  firstStored.resolve();

  await Promise.all([first, second]);
  expect(steps).toEqual(["first stored", "second read"]);
});
