import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import { hasOperatorGrant, isOperator, requireServiceTenant, type Tenant } from "../src/access";
import type { Env } from "../src/env";

const tenant = (email: string, service = false): Tenant => ({
  tenantId: email,
  accountConfigId: "account-config",
  email,
  service,
});

describe("operator access", () => {
  const env = { OPERATOR_EMAILS: "operator@remit.test, second@remit.test" };

  it("admits an operator email and refuses another email", () => {
    assert.equal(isOperator(tenant("Operator@remit.test"), env), true);
    assert.equal(isOperator(tenant("reader@remit.test"), env), false);
  });

  it("never admits a service token", () => {
    assert.equal(isOperator(tenant("operator@remit.test", true), env), false);
  });

  it("requires both the bearer grant and current operator membership", () => {
    assert.equal(hasOperatorGrant([], true), false);
    assert.equal(hasOperatorGrant(["operator"], false), false);
    assert.equal(hasOperatorGrant(["operator"], true), true);
  });
});

const encode = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString("base64url");

const signingKey = async (kid: string) => {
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
  return { kid, pair, jwk: { ...(await crypto.subtle.exportKey("jwk", pair.publicKey)), kid } };
};

type SigningKey = Awaited<ReturnType<typeof signingKey>>;

const serviceRequest = async (domain: string, key: SigningKey): Promise<Request> => {
  const signed = `${encode({ alg: "RS256", kid: key.kid })}.${encode({
    sub: "",
    common_name: "agent.access",
    iss: `https://${domain}`,
    aud: "aud",
    exp: Date.now() / 1000 + 600,
  })}`;
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key.pair.privateKey,
    Buffer.from(signed),
  );
  return new Request("https://app.test/api", {
    headers: {
      "cf-access-jwt-assertion": `${signed}.${Buffer.from(signature).toString("base64url")}`,
    },
  });
};

describe("Access signing keys", () => {
  const serveKeys = (t: TestContext, published: { keys: SigningKey[] }): (() => number) => {
    let fetches = 0;
    t.mock.method(globalThis, "fetch", async () => {
      fetches += 1;
      return Response.json({ keys: published.keys.map((key) => key.jwk) });
    });
    return () => fetches;
  };

  it("shares one refetch among concurrent unknown kids and caches the miss", async (t) => {
    const env = { ACCESS_TEAM_DOMAIN: "concurrent.access.test", ACCESS_AUD: "aud" } as Env;
    const fetches = serveKeys(t, { keys: [await signingKey("known")] });
    const strangers = await Promise.all(
      Array.from({ length: 20 }, (_, index) => signingKey(`unknown-${index}`)),
    );
    const requests = await Promise.all(
      strangers.map((key) => serviceRequest(env.ACCESS_TEAM_DOMAIN, key)),
    );
    const verify = () => Promise.all(requests.map((request) => requireServiceTenant(request, env)));
    const results = await verify();
    assert.ok(results.every((result) => !result.ok));
    assert.equal(fetches(), 1);
    await verify();
    assert.equal(fetches(), 1);
  });

  it("finds a rotated-in kid once the miss expires", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const env = { ACCESS_TEAM_DOMAIN: "rotation.access.test", ACCESS_AUD: "aud" } as Env;
    const rotated = await signingKey("rotated");
    const published = { keys: [await signingKey("old")] };
    const fetches = serveKeys(t, published);
    const request = await serviceRequest(env.ACCESS_TEAM_DOMAIN, rotated);
    assert.equal((await requireServiceTenant(request.clone(), env)).ok, false);
    published.keys.push(rotated);
    t.mock.timers.tick(30_000);
    assert.equal((await requireServiceTenant(request, env)).ok, true);
    assert.equal(fetches(), 2);
  });
});
