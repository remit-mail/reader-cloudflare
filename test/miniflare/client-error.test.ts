import { env as testEnv } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { commit } from "../../src/commit";
import type { Env } from "../../src/env";
import worker from "../../src/index";

const EMAIL = "reader@remit.test";
const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const BEACON = {
  kind: "signedOut",
  route: "/mail/$mailboxId/$threadId/",
  status: 0,
  buildCommit: COMMIT,
  clientTime: "2026-12-04T10:00:00.000Z",
};

const env = {
  DB: (testEnv as unknown as { DB: D1Database }).DB,
  ACCESS_DEV_IDENTITY: EMAIL,
  TENANT_RATE_LIMIT: { limit: async () => ({ success: true }) },
} as unknown as Env;

const report = (
  beacon: unknown,
  headers: Record<string, string> = {},
  method = "POST",
): Promise<Response> => {
  const body = JSON.stringify(beacon);
  return worker.fetch(
    new Request("http://localhost/api/client-errors", {
      method,
      headers: {
        "content-type": "application/json",
        "content-length": String(new TextEncoder().encode(body).length),
        ...headers,
      },
      body,
    }),
    env,
  );
};

const logLines = (): (() => Record<string, unknown>[]) => {
  const spies = [vi.spyOn(console, "info"), vi.spyOn(console, "warn")];
  return () =>
    spies.flatMap((spy) =>
      spy.mock.calls.map(([line]) => JSON.parse(String(line)) as Record<string, unknown>),
    );
};

const clientErrors = (lines: Record<string, unknown>[]) =>
  lines.filter((line) => line.event === "client.error");

afterEach(() => vi.restoreAllMocks());

describe("client error beacon", () => {
  it("logs one event of allowlisted fields with no identity", async () => {
    const lines = logLines();
    const response = await report({
      ...BEACON,
      url: "https://app.remit.test/mail/INBOX/thread-42",
      subject: "Quarterly numbers",
    });
    expect(response.status).toBe(204);
    expect(clientErrors(lines())).toEqual([
      {
        level: "warn",
        message: "client error",
        time: expect.any(String),
        correlationId: expect.any(String),
        route: "client-error",
        event: "client.error",
        clientKind: "signedOut",
        clientRoute: "/mail/$mailboxId/$threadId/",
        clientStatus: 0,
        buildCommit: COMMIT,
        clientTime: "2026-12-04T10:00:00.000Z",
        workerCommit: commit,
      },
    ]);
    for (const line of lines()) expect(line).not.toHaveProperty("tenantId");
    expect(lines().find((line) => line.event === "http.response")).toMatchObject({
      status: 204,
      d1Queries: 0,
    });
  });

  it("refuses a concrete path as the route without logging", async () => {
    const lines = logLines();
    const response = await report({ ...BEACON, route: "/mail/alice/payroll" });
    expect(response.status).toBe(400);
    expect(clientErrors(lines())).toEqual([]);
  });

  it("answers a body-bearing PUT with 405 before the size check", async () => {
    const response = await report(BEACON, { "content-length": "" }, "PUT");
    expect(response.status).toBe(405);
    expect(response.headers.get("Allow")).toBe("POST");
  });

  it("refuses a foreign origin before logging", async () => {
    const lines = logLines();
    const response = await report(BEACON, { origin: "https://evil.example" });
    expect(response.status).toBe(403);
    expect(clientErrors(lines())).toEqual([]);
  });
});
