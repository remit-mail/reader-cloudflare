import { createExecutionContext } from "cloudflare:test";
import { env as testEnv } from "cloudflare:workers";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { openSecret } from "../../src/crypto/envelope";
import type { Env } from "../../src/env";
import { OperatorSettings } from "../../src/operator-settings";
import type { GoogleClientInput } from "../../src/operator-settings-contract";

const { DB, MASTER_KEY } = testEnv as unknown as { DB: D1Database; MASTER_KEY: string };
const env = { DB, MASTER_KEY: { get: async () => MASTER_KEY } } as unknown as Env;
const settings = new OperatorSettings(createExecutionContext(), env);

const OPERATOR = "operator@remit.test";
const CLIENT: GoogleClientInput = {
  clientId: "example.apps.googleusercontent.com",
  clientSecret: "the-secret-of-the-google-client",
  services: ["Calendar"],
};

interface Row {
  readonly client_secret_sealed: number[];
  readonly iv: number[];
  readonly key_version: number;
  readonly version: number;
}

const storedRow = async (): Promise<Row> => {
  const row = await DB.prepare(
    "SELECT * FROM sign_in_client WHERE provider = 'google'",
  ).first<Row>();
  if (row === null) throw new Error("no Google client is stored");
  return row;
};

const storedSecret = async (): Promise<string> => {
  const row = await storedRow();
  return openSecret(env, "sign_in_client:google", {
    sealed: new Uint8Array(row.client_secret_sealed),
    iv: new Uint8Array(row.iv),
    keyVersion: row.key_version,
  });
};

const logged = (["log", "info", "warn", "error"] as const).map((level) => vi.spyOn(console, level));

beforeEach(() => settings.clearGoogleClient());

afterEach(() => {
  const lines = JSON.stringify(logged.map((spy) => spy.mock.calls));
  expect(lines).not.toContain(CLIENT.clientSecret);
  expect(lines).not.toContain(CLIENT.clientId);
});

it("stores the secret encrypted, and answers with everything but the secret", async () => {
  expect(await settings.writeGoogleClient(CLIENT, OPERATOR)).toEqual({ ok: true });
  const row = await storedRow();
  for (const value of Object.values(row)) {
    const text = Array.isArray(value) ? String.fromCharCode(...value) : String(value);
    expect(text).not.toContain(CLIENT.clientSecret);
  }
  expect(await storedSecret()).toBe(CLIENT.clientSecret);
  expect(await settings.readGoogleClient()).toEqual({
    state: "Configured",
    clientId: CLIENT.clientId,
    services: ["Calendar"],
    updatedAt: expect.any(Number),
    updatedBy: OPERATOR,
  });
  await settings.clearGoogleClient();
  expect(await settings.readGoogleClient()).toEqual({ state: "None" });
});

it("keeps the secret when it is left empty, but only for the same client", async () => {
  const kept = { ...CLIENT, clientSecret: "", services: ["Calendar", "Mail"] } as const;
  expect(await settings.writeGoogleClient(kept, OPERATOR)).toMatchObject({ ok: false });
  await settings.writeGoogleClient(CLIENT, OPERATOR);
  expect(await settings.writeGoogleClient(kept, OPERATOR)).toEqual({ ok: true });
  expect(await settings.readGoogleClient()).toMatchObject({ services: ["Calendar", "Mail"] });
  expect((await storedRow()).version).toBe(2);

  const other = { ...kept, clientId: "other.apps.googleusercontent.com" };
  expect(await settings.writeGoogleClient(other, OPERATOR)).toMatchObject({ ok: false });
  expect(await storedSecret()).toBe(CLIENT.clientSecret);
});

it("refuses a secret pasted as the client ID without repeating it", async () => {
  const swapped = { ...CLIENT, clientId: CLIENT.clientSecret };
  const answer = await settings.writeGoogleClient(swapped, OPERATOR);
  expect(answer.ok).toBe(false);
  expect(JSON.stringify(answer)).not.toContain(CLIENT.clientSecret);
  expect(await settings.readGoogleClient()).toEqual({ state: "None" });
});

it("keeps the client out of the error when the database fails", async () => {
  await DB.prepare("ALTER TABLE sign_in_client RENAME TO sign_in_client_away").run();
  try {
    const error = await settings.writeGoogleClient(CLIENT, OPERATOR).catch(String);
    expect(error).toContain("no such table");
    expect(error).not.toContain(CLIENT.clientId);
  } finally {
    await DB.prepare("ALTER TABLE sign_in_client_away RENAME TO sign_in_client").run();
  }
});
