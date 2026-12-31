import {
  applyD1Migrations,
  type D1Migration,
  listDurableObjectIds,
  runInDurableObject,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterAll, expect, vi } from "vitest";
import type { Env } from "../src/env";

await applyD1Migrations(
  env.DB,
  (env as unknown as { TEST_MIGRATIONS: D1Migration[] }).TEST_MIGRATIONS,
);

// A tenant object rings the bell for its search index in an alarm after its first start. The
// file waits for that, because a line it logs after the file has ended fails the run.
afterAll(async () => {
  const { TENANT_MAIL } = env as unknown as Env;
  for (const id of await listDurableObjectIds(TENANT_MAIL)) {
    await vi.waitFor(
      () =>
        runInDurableObject(TENANT_MAIL.get(id), async (_object, { storage }) =>
          expect(await storage.getAlarm()).toBeNull(),
        ),
      { timeout: 20_000, interval: 20 },
    );
  }
}, 30_000);
