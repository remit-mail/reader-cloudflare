import { env as testEnv } from "cloudflare:workers";
import { expect, it } from "vitest";

const { DB: db } = testEnv as unknown as { DB: D1Database };

const addCalendar = (id: string, values: Record<string, string>) => {
  const row = {
    calendar_id: id,
    account_config_id: "person",
    url_segment: id,
    display_name: id,
    created_at: 1,
    updated_at: 1,
    ...values,
  };
  const names = Object.keys(row);
  return db
    .prepare(`INSERT INTO calendar (${names}) VALUES (${names.map(() => "?")})`)
    .bind(...Object.values(row))
    .run();
};

it("gives a connected calendar that is stored without an address its own", async () => {
  const connected = { source: "Connected", remote_calendar_id: "Group@Example.test" };
  await addCalendar("without", connected);
  await addCalendar("with", { ...connected, remote_address: "other@example.test" });
  await addCalendar("own", {});

  const { results } = await db
    .prepare("SELECT calendar_id, remote_address FROM calendar ORDER BY calendar_id")
    .all();
  expect(results).toEqual([
    { calendar_id: "own", remote_address: "" },
    { calendar_id: "with", remote_address: "other@example.test" },
    { calendar_id: "without", remote_address: "group@example.test" },
  ]);
});
