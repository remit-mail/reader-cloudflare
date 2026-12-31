import { env as testEnv } from "cloudflare:workers";
import { beforeEach, expect, it, vi } from "vitest";
import { openAppDb } from "../../src/db/client";
import { accountConfigs } from "../../src/db/schema";
import type { Env } from "../../src/env";
import { tickEveryTenant } from "../../src/scheduler";

const env = testEnv as unknown as Env;
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const HOUR = Math.floor(Date.now() / HOUR_MS) * HOUR_MS;

const written: string[] = [];

beforeEach(() => {
  written.length = 0;
  for (const level of ["info", "error"] as const) {
    vi.spyOn(console, level).mockImplementation((line) => void written.push(String(line)));
  }
});

const tick = (now: number) =>
  tickEveryTenant(env, now, "JobsWorker", () => Promise.reject(new Error("nobody to tick")));

const linesOf = (event: string) =>
  written.map((line) => JSON.parse(line)).filter((line) => String(line.event).startsWith(event));

it("logs once an hour how many accounts are being removed, as numbers only", async () => {
  const row = (accountConfigId: string, hoursAgo?: number) => ({
    accountConfigId,
    userId: `secret-${accountConfigId}`,
    name: "secret-name",
    ...(hoursAgo !== undefined && {
      state: "deleting" as const,
      deletedAt: HOUR - hoursAgo * HOUR_MS,
    }),
    createdAt: 1,
    updatedAt: 1,
  });
  await openAppDb(env.DB)
    .insert(accountConfigs)
    .values([
      row("stays"),
      row("asked-now", 1),
      row("asked-today", 23),
      row("late", 25),
      row("old", 900),
    ]);

  for (let minutes = 0; minutes < 60; minutes += 5) {
    await tick(HOUR + minutes * MINUTE_MS + 30_000);
  }

  expect(linesOf("account-removals.")).toEqual([
    {
      level: "info",
      message: "accounts being removed",
      time: expect.any(String),
      event: "account-removals.counted",
      accounts: 4,
      longerThanOneDay: 2,
    },
  ]);
});

it("finishes the tick when the count fails", async () => {
  await env.DB.exec("ALTER TABLE account_config RENAME TO account_config_gone");

  await tick(HOUR);

  expect(linesOf("account-removals.")).toMatchObject([{ event: "account-removals.failed" }]);
});
