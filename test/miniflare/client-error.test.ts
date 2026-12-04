import { env as testEnv } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../../src/env";
import worker from "../../src/index";

const EMAIL = "reader@remit.test";
const COMMIT = "0123456789abcdef0123456789abcdef01234567";

const env = {
  DB: (testEnv as unknown as { DB: D1Database }).DB,
  ACCESS_DEV_IDENTITY: EMAIL,
  TENANT_RATE_LIMIT: { limit: async () => ({ success: true }) },
} as unknown as Env;

const report = (body: unknown): Promise<Response> =>
  worker.fetch(
    new Request("http://localhost/api/client-errors", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    env,
  );

const clientErrorLines = (warn: ReturnType<typeof vi.spyOn>): Record<string, unknown>[] =>
  warn.mock.calls
    .map(([line]) => JSON.parse(String(line)) as Record<string, unknown>)
    .filter((line) => line.event === "client.error");

afterEach(() => vi.restoreAllMocks());

describe("client error beacon", () => {
  it("logs only the allowlisted fields and the account config id", async () => {
    const warn = vi.spyOn(console, "warn");
    const response = await report({
      kind: "signedOut",
      route: "/mail/:mailboxId/:threadId",
      status: 0,
      buildCommit: COMMIT,
      clientTime: "2026-12-04T10:00:00.000Z",
      url: "https://app.remit.test/mail/INBOX/thread-42",
      subject: "Quarterly numbers",
    });
    expect(response.status).toBe(204);
    const [line] = clientErrorLines(warn);
    expect(line).toMatchObject({
      accountConfigId: expect.any(String),
      clientKind: "signedOut",
      clientRoute: "/mail/:mailboxId/:threadId",
      clientStatus: 0,
      buildCommit: COMMIT,
      clientTime: "2026-12-04T10:00:00.000Z",
    });
    const text = JSON.stringify(line);
    for (const leaked of ["thread-42", "Quarterly", "url", "subject", EMAIL]) {
      expect(text).not.toContain(leaked);
    }
  });

  it("refuses a concrete path as the route without logging", async () => {
    const warn = vi.spyOn(console, "warn");
    const response = await report({
      kind: "escalated",
      route: "/mail/INBOX/thread-42",
      buildCommit: COMMIT,
      clientTime: "2026-12-04T10:00:00.000Z",
    });
    expect(response.status).toBe(400);
    expect(clientErrorLines(warn)).toEqual([]);
  });
});
