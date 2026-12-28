import { env as testEnv } from "cloudflare:workers";
import { deriveAccountConfigId } from "@remit/data-ports/id";
import {
  buildBodyPartKey,
  buildExportArchiveKey,
  buildOutboxAttachmentKey,
} from "@remit/storage-service";
import { afterAll, beforeAll, describe, expect, inject, it, vi } from "vitest";
import { r2Storage } from "../../src/api/storage";
import type { Env } from "../../src/env";
import worker from "../../src/index";
import { emailOfTenant } from "../../src/tenant-email";

declare module "vitest" {
  interface ProvidedContext {
    webBuild: string;
  }
}

const SUBJECT = "offline-reader-subject";
const PARTITION = deriveAccountConfigId(SUBJECT);
const TEAM = "offline-host.cloudflareaccess.test";
const AUD = "offline-host-audience";
const ORIGIN = "https://app.remit.test";
const bodyKey = buildBodyPartKey(PARTITION, "account", "message", "1.2");
let signingKey: CryptoKey;

const encoded = (value: unknown): string =>
  btoa(JSON.stringify(value)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
const token = async (sub = SUBJECT, extra = {}): Promise<string> => {
  const unsigned = `${encoded({ alg: "RS256", kid: "offline-key" })}.${encoded({ sub, email: "reader@remit.test", iss: `https://${TEAM}`, aud: AUD, exp: Date.now() / 1000 + 300, ...extra })}`;
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    signingKey,
    new TextEncoder().encode(unsigned),
  );
  return `${unsigned}.${btoa(String.fromCharCode(...new Uint8Array(signature)))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "")}`;
};

const get = async (
  path: string,
  env: Env,
  assertion?: string,
  init: RequestInit = {},
): Promise<Response> => {
  const headers = new Headers(init.headers);
  if (assertion !== undefined) headers.set("cf-access-jwt-assertion", assertion);
  headers.set("X-Remit-Partition", "client-forged-partition");
  return worker.fetch(new Request(`${ORIGIN}${path}`, { ...init, headers }), env);
};

const workerEnv = (contentType = "text/html; charset=iso-8859-1"): Env =>
  ({
    DB: (testEnv as unknown as { DB: D1Database }).DB,
    ACCESS_TEAM_DOMAIN: TEAM,
    ACCESS_AUD: AUD,
    OPERATOR_EMAILS: "",
    TENANT_RATE_LIMIT: { limit: async () => ({ success: true }) },
    MAIL: {
      get: vi.fn(async () => ({
        body: "mail bytes",
        httpMetadata: { contentType },
      })),
    },
    ASSETS: { fetch: async () => new Response("shell or asset") },
    LOGIN_OPERATOR: { isDisabled: async (email: string) => email.startsWith("deleted-") },
  }) as unknown as Env;

beforeAll(async () => {
  const pair = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );
  signingKey = pair.privateKey;
  const jwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      expect(String(input)).toBe(`https://${TEAM}/cdn-cgi/access/certs`);
      return Response.json({ keys: [{ ...jwk, kid: "offline-key" }] });
    }),
  );
});

afterAll(() => vi.unstubAllGlobals());

describe("offline host contract", () => {
  const exp = Math.floor(Date.now() / 1000) + 300;
  const expiresAt = exp * 1000;

  it("returns the derived partition and expiry with no storage calls", async () => {
    const forbidden = vi.fn(() => {
      throw new Error("session must not touch storage");
    });
    const env = {
      ...workerEnv(),
      DB: { batch: forbidden, prepare: forbidden } as unknown as D1Database,
      TENANT_MAIL: { get: forbidden, idFromName: forbidden } as unknown as Env["TENANT_MAIL"],
    };
    const response = await get(
      "/api/session?partitionKey=forged",
      env,
      await token(SUBJECT, { exp }),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("X-Remit-Partition")).toBe(PARTITION);
    expect(await response.json()).toEqual({ partitionKey: PARTITION, expiresAt });
    expect(forbidden).not.toHaveBeenCalled();
  });

  it("routes the image proxy after authentication without storage access", async () => {
    const forbidden = vi.fn(() => {
      throw new Error("proxy must not touch storage");
    });
    const env = {
      ...workerEnv(),
      DB: { batch: forbidden, prepare: forbidden } as unknown as D1Database,
      TENANT_MAIL: { get: forbidden, idFromName: forbidden } as unknown as Env["TENANT_MAIL"],
      MAIL: { get: forbidden, put: forbidden } as unknown as Env["MAIL"],
    };
    const response = await get("/api/image-proxy", env, await token(), {
      method: "POST",
      body: "http://127.0.0.1/a",
    });
    expect(response.status).toBe(403);
    expect(response.headers.has("X-Remit-Partition")).toBe(false);
    expect(forbidden).not.toHaveBeenCalled();
  });

  it("partitions service tokens by their client id", async () => {
    const response = await get(
      "/api/session",
      workerEnv(),
      await token("", { common_name: "agent-client-id", exp }),
    );
    const partitionKey = deriveAccountConfigId("agent-client-id");
    expect(await response.json()).toEqual({ partitionKey, expiresAt });
    expect(response.headers.get("X-Remit-Partition")).toBe(partitionKey);
    expect(partitionKey).not.toBe(PARTITION);
  });

  it("refuses missing, invalid and expired Access assertions without provenance", async () => {
    for (const assertion of [undefined, "invalid", await token(SUBJECT, { exp: 1 })]) {
      for (const path of [
        "/api/session",
        "/api/image-proxy",
        `/content/${bodyKey}`,
        `/${buildExportArchiveKey(PARTITION, "job")}`,
      ]) {
        const response = await get(
          path,
          workerEnv(),
          assertion,
          path === "/api/image-proxy"
            ? { method: "POST", body: "https://images.example.org/a.png" }
            : {},
        );
        expect(response.status).toBe(401);
        if (path === "/api/session") expect(response.headers.get("Cache-Control")).toBe("no-store");
        expect(response.headers.has("X-Remit-Partition")).toBe(false);
      }
    }
  });

  it("refuses every signed-in request while a sign-out is under way", async () => {
    const cookie = `other=1; remit-signing-out=true; CF_Authorization=${await token()}`;
    for (const assertion of [undefined, await token()]) {
      for (const path of [
        "/api/session",
        "/api/me",
        `/content/${bodyKey}`,
        `/${buildExportArchiveKey(PARTITION, "job")}`,
      ]) {
        const env = workerEnv();
        const response = await get(path, env, assertion, { headers: { cookie } });
        expect(response.status, path).toBe(401);
        expect(response.headers.has("X-Remit-Partition")).toBe(false);
        expect(env.MAIL.get).not.toHaveBeenCalled();
      }
    }
  });

  it.each(["/consent?client_id=x", "/device?user_code=ABCD", "/auth/oauth2/authorize?client_id=x"])(
    "sends %s to the app while a sign-out is under way",
    async (path) => {
      const response = await get(path, workerEnv(), await token(), {
        headers: { cookie: "remit-signing-out=true" },
        redirect: "manual",
      });
      expect(response.status).toBe(303);
      expect(response.headers.get("Location")).toBe(`${ORIGIN}/`);
    },
  );

  it("still serves the app and the sign-out itself while a sign-out is under way", async () => {
    const cookie = "remit-signing-out=true";
    const env = { ...workerEnv(), LOGIN_ORIGIN: "https://login.remit.test" };
    for (const path of ["/", "/mail/inbox", "/config.js", "/sw.js"]) {
      expect((await get(path, env, undefined, { headers: { cookie } })).status, path).toBe(200);
    }
    expect((await get("/signout", env, undefined, { headers: { cookie } })).status).toBe(403);
    const signedOut = await get("/signout", env, undefined, {
      method: "POST",
      headers: { cookie, origin: ORIGIN },
    });
    expect(signedOut.status).toBe(303);
    expect(signedOut.headers.get("Location")).toBe("https://login.remit.test/sign-out");
    expect(signedOut.headers.get("Set-Cookie")).toMatch(/^remit-signing-out=; Path=\/; Max-Age=0;/);
  });

  it("names the web bundle's build on accepted, refused and failed API answers", async () => {
    const webBuild = inject("webBuild");
    expect(webBuild).toMatch(/^[0-9a-f]{40}$/);
    const accepted = await get("/api/session", workerEnv(), await token());
    const refused = await get("/api/session", workerEnv());
    const failed = await get("/api/config", workerEnv(), await token());
    expect([accepted, refused, failed].map(({ status }) => status)).toEqual([200, 401, 500]);
    for (const { headers } of [accepted, refused, failed])
      expect(headers.get("X-Remit-Build")).toBe(webBuild);
  });

  it("rejects session mutations", async () => {
    const response = await get("/api/session", workerEnv(), await token(), { method: "POST" });
    expect(response.status).toBe(405);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.has("X-Remit-Partition")).toBe(false);
  });

  it("preserves part MIME, bytes and security headers regardless of authorization query", async () => {
    const env = workerEnv();
    for (const query of ["?signature=old", "?signature=renewed&partitionKey=forged"]) {
      const response = await get(`/content/${bodyKey}${query}`, env, await token());
      expect(response.status).toBe(200);
      expect(await response.text()).toBe("mail bytes");
      expect(response.headers.get("X-Remit-Partition")).toBe(PARTITION);
      expect(response.headers.get("Content-Type")).toBe("text/html; charset=iso-8859-1");
      expect(response.headers.get("Cache-Control")).toBe("private, no-cache");
      expect(response.headers.get("Content-Security-Policy")).toBe(
        "sandbox; default-src 'none'; img-src * data:; style-src 'unsafe-inline'",
      );
      expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(env.MAIL.get).toHaveBeenLastCalledWith(bodyKey);
    }
  });

  it("serves owned attachments and rejects other tenants before reading R2", async () => {
    const env = workerEnv("application/pdf");
    const key = buildOutboxAttachmentKey(PARTITION, "account", "draft", "attachment");
    const response = await get(`/content/${key}`, env, await token());
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("application/pdf");
    expect(response.headers.get("X-Remit-Partition")).toBe(PARTITION);
    vi.mocked(env.MAIL.get).mockClear();
    const foreign = buildBodyPartKey(deriveAccountConfigId("another"), "account", "message", "1");
    const denied = await get(`/content/${foreign}?partitionKey=${PARTITION}`, env, await token());
    expect(denied.status).toBe(404);
    expect(denied.headers.has("X-Remit-Partition")).toBe(false);
    expect(env.MAIL.get).not.toHaveBeenCalled();
  });

  it("does not label rate refusals or storage failures as tenant data", async () => {
    const env = {
      ...workerEnv(),
      TENANT_RATE_LIMIT: { limit: async () => ({ success: false }) },
    };
    const refused = await get("/api/session", env, await token());
    expect(refused.status).toBe(429);
    expect(refused.headers.get("Cache-Control")).toBe("no-store");
    expect(refused.headers.has("X-Remit-Partition")).toBe(false);
    const broken = workerEnv();
    vi.mocked(broken.MAIL.get).mockRejectedValue(new Error("storage failed"));
    const failed = await get(`/content/${bodyKey}`, broken, await token());
    expect(failed.status).toBe(500);
    expect(failed.headers.has("X-Remit-Partition")).toBe(false);
  });

  it("keeps exports outside content paths and disables caching", async () => {
    const env = workerEnv();
    const key = buildExportArchiveKey(PARTITION, "job");
    const url = await r2Storage(env.MAIL, ORIGIN).getPresignedDownloadUrl(key);
    expect(url).toBe(`${ORIGIN}/${key}`);
    expect(await r2Storage(env.MAIL, ORIGIN).getPresignedDownloadUrl(bodyKey)).toBe(
      `${ORIGIN}/content/${bodyKey}`,
    );
    const response = await get(`/${key}`, env, await token());
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(response.headers.get("Content-Disposition")).toContain("remit-export-job.zip");
    expect(response.headers.has("X-Remit-Partition")).toBe(false);
    expect((await get(`/content/${key}`, env, await token())).status).toBe(404);
    vi.mocked(env.MAIL.get).mockClear();
    const foreign = await get(
      `/${buildExportArchiveKey(deriveAccountConfigId("another"), "job")}`,
      env,
      await token(),
    );
    expect(foreign.status).toBe(404);
    expect(foreign.headers.get("Cache-Control")).toContain("no-store");
    expect(env.MAIL.get).not.toHaveBeenCalled();
  });

  it("refuses a sign-out that is not a same-origin post, and every path under it", async () => {
    const env = workerEnv();
    const signOut = (init: RequestInit) => get("/signout", env, undefined, init);

    for (const refused of [
      await signOut({ method: "POST", headers: { origin: "https://attacker.example" } }),
      await signOut({ method: "POST" }),
      await signOut({ method: "GET" }),
    ]) {
      expect(refused.status).toBe(403);
      expect(refused.headers.has("Clear-Site-Data")).toBe(false);
      expect(refused.headers.has("Location")).toBe(false);
      expect(refused.headers.has("Set-Cookie")).toBe(false);
    }
    const descendant = await get("/signout/x", env, undefined, {
      method: "POST",
      headers: { origin: ORIGIN },
    });
    expect(descendant.status).toBe(404);
    expect(descendant.headers.has("Clear-Site-Data")).toBe(false);
  });

  // Access lets everyone through to these paths and all below them.
  it.each([
    ["/api/accounts/oauth/unlisted/callback", 404, "NotFound"],
    ["/api/accounts/oauth/unlisted/callback/x", 401, "Unauthorized"],
    ["/api/accounts/oauth/unlisted/x/callback", 401, "Unauthorized"],
    ["/api/calendar-notifications/unlisted", 404, "NotFound"],
    ["/api/calendar-notifications/unlisted/x", 401, "Unauthorized"],
  ])("refuses a call to %s without a login and touches no storage", async (path, status, code) => {
    const forbidden = vi.fn(() => {
      throw new Error("a refused call must not touch storage");
    });
    const env = {
      ...workerEnv(),
      DB: { batch: forbidden, prepare: forbidden } as unknown as D1Database,
      TENANT_MAIL: { get: forbidden, idFromName: forbidden } as unknown as Env["TENANT_MAIL"],
    };
    for (const method of ["GET", "POST"]) {
      const response = await get(path, env, undefined, { method });
      expect(response.status).toBe(status);
      expect(await response.json()).toMatchObject({ code });
    }
    expect(forbidden).not.toHaveBeenCalled();
  });

  it("does not label the SPA shell with data provenance", async () => {
    const response = await get("/", workerEnv());
    expect(response.status).toBe(200);
    expect(response.headers.has("X-Remit-Partition")).toBe(false);
  });
});

describe("tenant directory", () => {
  const db = (testEnv as unknown as { DB: D1Database }).DB;
  // Past the limit no handler runs, so a recorded person was recorded on admission.
  const limitedEnv = (): Env => ({
    ...workerEnv(),
    TENANT_RATE_LIMIT: { limit: async () => ({ success: false }) },
  });

  const agentEnv = (): Env => ({
    ...workerEnv(),
    AGENT_TENANT: "agent-client-id",
    LOGIN_MAIL: { latest: async () => [] },
  });

  it.each([
    "/api/me",
    "/content/part",
    "/exports/archive",
    "/outbox-upload/attachment",
    "/consent",
    "/device",
  ])("records a new person on %s before the rate limit", async (path) => {
    const sub = `new-person-on-${path}`;
    const response = await get(
      path,
      limitedEnv(),
      await token(sub, { email: `${sub}@Remit.test` }),
    );
    expect(response.status).toBe(429);
    expect(await emailOfTenant(db, sub)).toBe(`${sub}@remit.test`);
  });

  it.each(["/api/me", "/content/part"])(
    "refuses a person on %s whose sign-in is deleted while Access still lets them in",
    async (path) => {
      const sub = `deleted-on-${path}`;
      const assertion = await token(sub, { email: "deleted-person@remit.test" });
      expect((await get(path, workerEnv(), assertion)).status).toBe(401);
      expect(await emailOfTenant(db, sub)).toBeUndefined();
    },
  );

  it("keeps serving somebody it knows, and never asks the login Worker about them again", async () => {
    const isDisabled = vi.fn(async () => false);
    const env = { ...workerEnv(), LOGIN_OPERATOR: { isDisabled } } as unknown as Env;
    const sub = "known-person";
    const status = async (email: string) =>
      (await get("/content/part", env, await token(sub, { email }))).status;

    expect(await status("Known-Person@Remit.test")).toBe(404);
    isDisabled.mockRejectedValue(new Error("the login Worker is down"));
    expect(await status("known-person@remit.test")).toBe(404);
    expect(isDisabled).toHaveBeenCalledOnce();
  });

  it("lets somebody in for the first time as soon as the login Worker answers", async () => {
    const isDisabled = vi.fn().mockRejectedValueOnce(new Error("the login Worker is down"));
    const env = { ...workerEnv(), LOGIN_OPERATOR: { isDisabled } } as unknown as Env;
    const sub = "first-sign-in";
    const status = async () =>
      (await get("/content/part", env, await token(sub, { email: `${sub}@remit.test` }))).status;

    // A 401 would sign them out of the app, and their sign-in is fine.
    expect(await status()).toBe(500);
    expect(await emailOfTenant(db, sub)).toBeUndefined();
    isDisabled.mockResolvedValue(false);
    expect(await status()).toBe(404);
    expect(await emailOfTenant(db, sub)).toBe(`${sub}@remit.test`);
  });

  it("lets somebody back in whose data is gone and whose sign-in is not", async () => {
    const sub = "data-gone";
    const assertion = await token(sub, { email: `${sub}@remit.test` });
    const status = async () => (await get("/content/part", workerEnv(), assertion)).status;
    expect(await status()).toBe(404);
    await db.prepare("DELETE FROM tenant_email WHERE tenant_id = ?").bind(sub).run();

    expect(await status()).toBe(404);
    expect(await emailOfTenant(db, sub)).toBe(`${sub}@remit.test`);
  });

  it("records a new person in the MCP browser callback", async () => {
    const env = {
      ...workerEnv(),
      PUBLIC_ORIGIN: ORIGIN,
      MCP_AUTH_SECRET: { get: async () => "offline-host-secret-of-at-least-32-chars" },
      LOGIN_OPERATOR: { isDisabled: async () => false },
    } as unknown as Env;
    const sub = "new-person-in-mcp-callback";
    const assertion = await token(sub, { email: "mcp-callback@remit.test" });
    const response = await get("/auth/device?user_code=UNKNOWN", env, assertion);
    expect(response.status).toBe(400);
    expect(await emailOfTenant(db, sub)).toBe("mcp-callback@remit.test");
  });

  it.each([
    ["a person without an email", "no-email", { email: undefined }],
    ["a person with an empty email", "empty-email", { email: "" }],
    ["a service token", "", { common_name: "service", email: undefined }],
    ["a service token with an email", "", { common_name: "mailed-service" }],
  ])("does not record %s", async (_who, sub, claims: Record<string, unknown>) => {
    const response = await get("/api/me", limitedEnv(), await token(sub, claims));
    expect(response.status).toBe(429);
    expect(await emailOfTenant(db, sub || String(claims.common_name))).toBeUndefined();
  });

  it.each(["/api/mcp", "/api/dev/login-mail"])(
    "refuses a person on %s without recording them",
    async (path) => {
      const sub = `person-refused-on-${path}`;
      const response = await get(path, agentEnv(), await token(sub));
      expect(response.status).toBe(401);
      expect(await emailOfTenant(db, sub)).toBeUndefined();
    },
  );

  it("serves captured login mail to the agent service token only", async () => {
    const statusFor = async (clientId: string): Promise<number> => {
      const assertion = await token("", { common_name: clientId });
      return (await get("/api/dev/login-mail", agentEnv(), assertion)).status;
    };
    expect(await statusFor("another-client-id")).toBe(403);
    expect(await statusFor("agent-client-id")).toBe(200);
  });
});
