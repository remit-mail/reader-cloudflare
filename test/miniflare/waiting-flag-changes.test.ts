import { env as testEnv } from "cloudflare:workers";
import { expect, it, vi } from "vitest";
import { builtAt } from "../../src/commit";
import type { Env } from "../../src/env";
import { logWaitingFlagChanges } from "../../src/waiting-flag-changes";
import { personWith } from "../fixtures/person";

const env = testEnv as unknown as Env;
const MINUTE_MS = 60_000;

type Change = readonly [flag: string, operation: string, state: string, minutesOld: number];

const objectWith = async (tenantId: string, changes: readonly Change[]) => {
  const { inObject } = await personWith(tenantId);
  await inObject((_, { storage: { sql } }) => {
    for (const [at, [flag, operation, state, minutesOld]] of changes.entries()) {
      const madeAt = Date.now() - minutesOld * MINUTE_MS;
      sql.exec(
        "INSERT INTO message_flag_push VALUES (?, ?, 'secret-account', '', 'secret-folder', ?, ?, ?, ?)",
        `secret-mail-${at}`,
        flag,
        operation,
        state,
        madeAt,
        madeAt,
      );
    }
    // Only the first change still has its mail.
    sql.exec(
      `INSERT INTO message (message_id, mailbox_id, uid, sequence_number, rfc822_size, internal_date,
         envelope_id, root_body_part_id, status, created_at, updated_at)
       VALUES ('secret-mail-0', 'secret-folder', 1, 1, 1, 1, '', '', 'active', 1, 1)`,
    );
  });
  return inObject;
};

it("logs what waits in every mail object, once for each release, as numbers only", async () => {
  await objectWith("flags-some", [
    ["\\Seen", "add", "processing", 3000],
    ["\\Seen", "add", "processing", 21],
    ["\\Seen", "add", "processing", 19],
    ["\\Seen", "remove", "queued", 1],
    ["\\Flagged", "add", "pending", 60],
    ["$Junk", "remove", "pending", 5],
    ["$NotJunk", "add", "pending", 5],
  ]);
  await objectWith("flags-none", []);
  const inBroken = await objectWith("flags-broken", []);
  await inBroken((_, { storage: { sql } }) => void sql.exec("DROP TABLE message_flag_push"));
  const written: string[] = [];
  for (const level of ["info", "error"] as const) {
    vi.spyOn(console, level).mockImplementation((line) => {
      if (String(line).includes("flag-changes.")) written.push(String(line));
    });
  }

  const people = ["flags-broken", "flags-some", "flags-none"];
  for (let minutes = 0; minutes <= 60; minutes += 5) {
    await logWaitingFlagChanges(env, people, builtAt + minutes * MINUTE_MS + 30_000);
  }

  const ages = (olderThan20Minutes: number, oldestMinutes: number, newestMinutes: number) => ({
    olderThan20Minutes,
    oldestMinutes,
    newestMinutes,
  });
  const other = { flag: "other", state: "pending", waiting: 1, withoutMail: 1, ...ages(0, 5, 5) };
  expect(written.map((line) => JSON.parse(line))).toMatchObject([
    { event: "flag-changes.failed", tenantId: "flags-broken" },
    {
      event: "flag-changes.counted",
      tenantId: "flags-some",
      read: 4,
      star: 1,
      other: 2,
      changes: [
        { ...other, operation: "add" },
        { ...other, operation: "remove" },
        {
          flag: "read",
          operation: "add",
          state: "processing",
          waiting: 3,
          withoutMail: 2,
          ...ages(2, 3000, 19),
        },
        {
          flag: "read",
          operation: "remove",
          state: "queued",
          waiting: 1,
          withoutMail: 1,
          ...ages(0, 1, 1),
        },
        {
          flag: "star",
          operation: "add",
          state: "pending",
          waiting: 1,
          withoutMail: 1,
          ...ages(1, 60, 60),
        },
      ],
    },
    { event: "flag-changes.counted", tenantId: "flags-none", read: 0, star: 0, changes: [] },
    { event: "flag-changes.total", mailObjects: 3, counted: 2, missing: 1 },
  ]);
  expect(written.join()).not.toMatch(/secret/);
});
