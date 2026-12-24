import type { CalendarListResponse } from "@remit/api-openapi-types";
import { expect, it } from "vitest";
import { CALENDAR_FEED_MAX_BYTES } from "../../src/api/host-limits";
import type { QueueEnvelope } from "../../src/queue/routing";
import { personWith } from "../fixtures/person";

const TOO_LARGE = `the feed is larger than ${CALENDAR_FEED_MAX_BYTES / (1024 * 1024)} MB`;

it("refuses a calendar over the largest feed, when it is added and when it is refreshed", async () => {
  const { api, deliver, jobs } = await personWith("feed-size");
  const subscribe = (feed: string) =>
    api("POST", "/calendars", {
      displayName: feed,
      urlSegment: feed,
      subscriptionUrl: `https://calendar.example/${feed}/basic.ics`,
    });
  const errors = async () =>
    (await (await api("GET", "/calendars")).json<CalendarListResponse>()).items
      .filter(({ source }) => source === "Subscribed")
      .map(({ subscriptionError }) => subscriptionError);

  const refused = await subscribe("large");
  expect(refused.status).toBe(400);
  expect(await refused.json()).toMatchObject({
    code: "subscription_too_large",
    message: `the calendar was not created: ${TOO_LARGE}`,
    details: { maxMegabytes: "2" },
  });
  expect((await subscribe("grown")).status).toBe(200);
  expect(await errors()).toEqual([""]);

  await api("POST", "/calendars/refresh");
  expect(await deliver(jobs[0] as QueueEnvelope)).toBe("Acked");

  expect(await errors()).toEqual([TOO_LARGE]);
}, 30_000);
