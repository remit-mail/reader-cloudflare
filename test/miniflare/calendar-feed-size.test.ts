import { env as testEnv } from "cloudflare:workers";
import type { CalendarListResponse } from "@remit/api-openapi-types";
import { expect, it, vi } from "vitest";
import { CALENDAR_FEED_MAX_BYTES } from "../../src/api/host-limits";
import type { Env } from "../../src/env";
import worker from "../../src/index";

const TOO_LARGE = `the feed is larger than ${CALENDAR_FEED_MAX_BYTES / (1024 * 1024)} MB`;

const env = {
  ...(testEnv as unknown as Env),
  ACCESS_DEV_IDENTITY: "calendars@remit.test",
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

const subscribe = (feed: string): Promise<Response> =>
  call("POST", "/calendars", {
    displayName: feed,
    urlSegment: feed,
    subscriptionUrl: `https://calendar.example/${feed}/basic.ics`,
  });

const subscribed = async () =>
  (await (await call("GET", "/calendars")).json<CalendarListResponse>()).items.filter(
    ({ source }) => source === "Subscribed",
  );

it("refuses a calendar over the largest feed, when it is added and when it is refreshed", async () => {
  const refused = await subscribe("large");
  expect(refused.status).toBe(400);
  expect(await refused.json()).toMatchObject({
    code: "subscription_too_large",
    message: `the calendar was not created: ${TOO_LARGE}`,
    details: { maxMegabytes: "2" },
  });
  expect((await subscribe("grown")).status).toBe(200);
  expect((await subscribed()).map(({ subscriptionError }) => subscriptionError)).toEqual([""]);

  await call("POST", "/calendars/refresh");

  await vi.waitFor(async () => {
    expect((await subscribed()).map(({ subscriptionError }) => subscriptionError)).toEqual([
      TOO_LARGE,
    ]);
  }, 10_000);
}, 30_000);
