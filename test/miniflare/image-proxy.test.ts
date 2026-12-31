import { IMAGE_MAX_BYTES } from "@remit/backend/image-proxy";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../../src/env";
import worker from "../../src/index";

const env = {
  ACCESS_DEV_IDENTITY: "reader@remit.test",
  TENANT_RATE_LIMIT: { limit: async () => ({ success: true }) },
} as unknown as Env;

const PICTURE = "https://images.example.org/private?tracking=secret";

const ask = (init: RequestInit, path = "/api/image-proxy"): Promise<Response> =>
  worker.fetch(new Request(`http://localhost${path}`, init), env);

const network = (answer: (url: string) => Response) => {
  const mock = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) =>
    answer(String(input)),
  );
  vi.stubGlobal("fetch", mock);
  return mock;
};
const picture = (body: BodyInit = "image bytes"): Response =>
  new Response(body, { headers: { "Content-Type": "image/png" } });

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// The rules for an address and an answer are tested in reader, next to the code.
describe("pictures through the Worker", () => {
  it("fetches the address in the body, and passes on nothing of the caller", async () => {
    const fetch = network(() => picture());
    const response = await ask({
      method: "POST",
      body: PICTURE,
      headers: { Cookie: "session=private", Authorization: "Bearer private" },
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("image bytes");
    const session = await ask({}, "/api/session");
    expect(response.headers.get("X-Remit-Partition")).toMatch(/./);
    expect(response.headers.get("X-Remit-Partition")).toBe(
      session.headers.get("X-Remit-Partition"),
    );
    expect(fetch.mock.calls.map(([url]) => String(url))).toEqual([PICTURE]);
    expect(fetch.mock.calls[0]?.[1]).toMatchObject({
      redirect: "manual",
      headers: { "User-Agent": "Remit-Image-Proxy/1.0", Accept: "image/*" },
    });
  });

  it("refuses an address inside a network, also after a redirect", async () => {
    for (const inside of ["http://169.254.169.254/latest", "http://router.home.arpa/a"]) {
      const fetch = network(
        () => new Response(null, { status: 302, headers: { Location: inside } }),
      );
      expect((await ask({ method: "POST", body: inside })).status).toBe(403);
      expect(fetch).not.toHaveBeenCalled();
      expect((await ask({ method: "POST", body: PICTURE })).status).toBe(403);
      expect(fetch.mock.calls.map(([url]) => String(url))).toEqual([PICTURE]);
    }
  });

  it("takes only a POST, and no address from the query", async () => {
    const fetch = network(() => picture());
    const path = `/api/image-proxy?url=${encodeURIComponent(PICTURE)}`;
    const read = await ask({}, path);
    expect(read.status).toBe(405);
    expect(read.headers.get("Allow")).toBe("POST");
    expect((await ask({ method: "POST" }, path)).status).toBe(400);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("logs a refusal with its request and nothing of the address", async () => {
    const spies = (["info", "warn", "error"] as const).map((level) => vi.spyOn(console, level));
    network(() => picture(new Uint8Array(IMAGE_MAX_BYTES + 1)));
    const response = await ask({ method: "POST", body: PICTURE });
    await expect(response.arrayBuffer()).rejects.toThrow("Image stream refused");
    const lines = spies.flatMap((spy) => spy.mock.calls.map(([line]) => String(line)));
    expect(lines.join("\n")).not.toMatch(/example\.org|private|secret/);
    expect(lines.map((line) => JSON.parse(line))).toContainEqual({
      level: "warn",
      message: "external image refused",
      time: expect.any(String),
      correlationId: response.headers.get("x-correlation-id"),
      tenantId: expect.any(String),
      route: "image-proxy",
      event: "image.refused",
      reason: "TooLarge",
    });
  });
});
