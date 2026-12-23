import { afterEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../../src/env";
import { IMAGE_MAX_BYTES, serveImageProxy } from "../../src/image-proxy";
import worker from "../../src/index";

const env = {
  ACCESS_DEV_IDENTITY: "reader@remit.test",
  TENANT_RATE_LIMIT: { limit: async () => ({ success: true }) },
} as unknown as Env;

// What the proxy must never ask for, as the address in the email or as a redirect.
const FORBIDDEN = [
  ["Scheme", "ftp://images.example.org/a.png"],
  ["Scheme", "file:///etc/passwd"],
  ["Scheme", "data:image/png;base64,AAAA"],
  ["Port", "https://images.example.org:8080/a.png"],
  ["Credentials", "https://user:password@example.org/a.png"],
  ["Hostname", "https://8.8.8.8/a"],
  ["Hostname", "http://169.254.169.254/latest/meta-data"],
  ["Hostname", "http://2130706433/a"],
  ["Hostname", "http://0x7f000001/a"],
  ["Hostname", "http://0177.0.0.1/a"],
  ["Hostname", "http://127.0.0.1./a"],
  ["Hostname", "http://[::ffff:127.0.0.1]/a"],
  ["Hostname", "https://[2606:4700:4700::1111]/a"],
  ["Hostname", "http://localhost/a"],
  ["Hostname", "http://printer/a"],
  ["Hostname", "http://foo.localhost./a"],
  ["Hostname", "http://printer.local/a"],
  ["Hostname", "http://router.home.arpa/a"],
] as const;

const request = (url: string, init: RequestInit = {}): Request =>
  new Request("https://app.remit.test/api/image-proxy", {
    method: "POST",
    body: url,
    ...init,
  });
const image = (headers: Record<string, string> = {}): Response =>
  new Response("image bytes", {
    headers: { "Content-Type": "image/png", ...headers },
  });
const redirect = (location?: string, status = 302): Response =>
  new Response("moved", { status, headers: location === undefined ? {} : { Location: location } });
const network = (
  upstream: (url: string) => Response | Promise<Response> = () => image(),
): ReturnType<typeof vi.fn> => {
  const mock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    expect(init?.redirect).toBe("manual");
    return upstream(String(input));
  });
  vi.stubGlobal("fetch", mock);
  return mock;
};
const asked = (fetch: ReturnType<typeof vi.fn>): string[] =>
  fetch.mock.calls.map(([input]) => String(input));
const logged = (): (() => Record<string, unknown>[]) => {
  const spies = [vi.spyOn(console, "info"), vi.spyOn(console, "warn")];
  return () => spies.flatMap((spy) => spy.mock.calls.map(([line]) => JSON.parse(String(line))));
};
const refusals = (lines: Record<string, unknown>[]) =>
  lines.filter((line) => line.event === "image.refused");
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("external image proxy", () => {
  it("refuses missing or malformed URLs with 400", async () => {
    const lines = logged();
    for (const url of ["", "not a URL"])
      expect((await serveImageProxy(request(url), "tenant")).status).toBe(400);
    expect(refusals(lines())).toMatchObject([{ reason: "Hostname" }, { reason: "Hostname" }]);
  });
  it.each(FORBIDDEN)("refuses with 403 before fetching (%s): %s", async (_reason, url) => {
    const fetch = network();
    expect((await serveImageProxy(request(url), "tenant")).status).toBe(403);
    expect(fetch).not.toHaveBeenCalled();
  });
  it.each(FORBIDDEN)(
    "refuses a redirect without fetching its target (%s): %s",
    async (reason, url) => {
      const lines = logged();
      const fetch = network((from) =>
        redirect(from.endsWith("/first") ? "https://cdn.example.org/second" : url),
      );
      const response = await serveImageProxy(request("https://images.example.org/first"), "tenant");
      expect(response.status).toBe(403);
      expect(response.headers.has("Location")).toBe(false);
      expect(response.headers.has("X-Remit-Partition")).toBe(false);
      expect(asked(fetch)).toEqual([
        "https://images.example.org/first",
        "https://cdn.example.org/second",
      ]);
      expect(refusals(lines())).toMatchObject([{ reason }]);
    },
  );
  it("checks a redirect that names only a host", async () => {
    const fetch = network(() => redirect("//127.0.0.1/secret"));
    const response = await serveImageProxy(request("https://images.example.org/a"), "tenant");
    expect(response.status).toBe(403);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it.each([301, 302, 303, 307, 308])("follows a %i to the image", async (status) => {
    const cancelled = vi.fn();
    const fetch = network((url) => {
      if (url === "https://images.example.org/dir/a?id=1")
        return new Response(new ReadableStream({ cancel: cancelled }), {
          status,
          headers: { Location: "../b?id=2", "Set-Cookie": "tracking=1" },
        });
      if (url === "https://images.example.org/b?id=2")
        return redirect("http://cdn.example.org/c#part", status);
      return image();
    });
    const response = await serveImageProxy(
      request("https://images.example.org/dir/a?id=1"),
      "tenant",
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("image bytes");
    expect(asked(fetch)).toEqual([
      "https://images.example.org/dir/a?id=1",
      "https://images.example.org/b?id=2",
      "http://cdn.example.org/c",
    ]);
    for (const [, init] of fetch.mock.calls)
      expect(init?.headers).toEqual({ "User-Agent": "Remit-Image-Proxy/1.0", Accept: "image/*" });
    expect(cancelled).toHaveBeenCalledOnce();
  });
  it("follows 20 redirects and refuses the next", async () => {
    const lines = logged();
    const chain = (length: number) =>
      network((url) => {
        const step = Number(new URL(url).pathname.slice(1));
        return step === length ? image() : redirect(`/${step + 1}`);
      });
    chain(20);
    const response = await serveImageProxy(request("https://images.example.org/0"), "tenant");
    expect(await response.text()).toBe("image bytes");
    const fetch = chain(21);
    const refused = await serveImageProxy(request("https://images.example.org/0"), "tenant");
    expect(refused.status).toBe(403);
    expect(fetch).toHaveBeenCalledTimes(21);
    expect(refusals(lines())).toMatchObject([{ reason: "TooManyRedirects" }]);
  });
  it("refuses a redirect without a usable Location with 502", async () => {
    const lines = logged();
    for (const location of [undefined, "https://"]) {
      const fetch = network(() => redirect(location));
      const response = await serveImageProxy(request("https://images.example.org/a"), "tenant");
      expect(response.status).toBe(502);
      expect(fetch).toHaveBeenCalledTimes(1);
    }
    expect(refusals(lines())).toMatchObject([{ reason: "Upstream" }, { reason: "Upstream" }]);
  });
  it("starts again at the first address when a redirect target fails", async () => {
    vi.useFakeTimers();
    let failures = 1;
    const fetch = network((url) => {
      if (url.endsWith("/a")) return redirect("/b");
      return failures-- > 0 ? new Response(null, { status: 503 }) : image();
    });
    const pending = serveImageProxy(request("https://images.example.org/a"), "tenant");
    await vi.advanceTimersByTimeAsync(100);
    expect(await (await pending).text()).toBe("image bytes");
    expect(asked(fetch).map((url) => new URL(url).pathname)).toEqual(["/a", "/b", "/a", "/b"]);
  });
  it("logs a refusal with its request and nothing of the address", async () => {
    const lines = logged();
    network(
      () =>
        new Response(new Uint8Array(IMAGE_MAX_BYTES + 1), {
          headers: { "Content-Type": "image/png" },
        }),
    );
    const response = await worker.fetch(
      new Request("http://localhost/api/image-proxy", {
        method: "POST",
        body: "https://images.example.org/private?tracking=secret",
      }),
      env,
    );
    await expect(response.arrayBuffer()).rejects.toThrow("Image stream refused");
    expect(refusals(lines())).toEqual([
      {
        level: "warn",
        message: "external image refused",
        time: expect.any(String),
        correlationId: response.headers.get("x-correlation-id"),
        tenantId: expect.any(String),
        route: "image-proxy",
        event: "image.refused",
        reason: "TooLarge",
      },
    ]);
  });
  it("cancels a pending upstream read without a refusal when the client stops reading", async () => {
    const lines = logged();
    const pulled = Promise.withResolvers<void>();
    const cancelled = vi.fn();
    network(
      () =>
        new Response(
          new ReadableStream(
            {
              pull() {
                pulled.resolve();
                return new Promise(() => undefined);
              },
              cancel: cancelled,
            },
            { highWaterMark: 0 },
          ),
          { headers: { "Content-Type": "image/png" } },
        ),
    );
    const response = await serveImageProxy(request("https://images.example.org/a"), "tenant");
    const reader = response.body?.getReader();
    const read = reader?.read();
    await pulled.promise;
    await reader?.cancel();
    expect(await read).toMatchObject({ done: true });
    expect(cancelled).toHaveBeenCalledOnce();
    expect(refusals(lines())).toEqual([]);
  });
  it("refuses any other status with 502", async () => {
    const lines = logged();
    network(() => new Response(null, { status: 404 }));
    expect((await serveImageProxy(request("https://images.example.org/a"), "tenant")).status).toBe(
      502,
    );
    expect(refusals(lines())).toMatchObject([{ reason: "Upstream" }]);
  });
  it("refuses HTML, missing MIME and SVG with 415", async () => {
    const lines = logged();
    for (const mime of ["text/html", "", "image/svg+xml; charset=utf-8"]) {
      network(() => image({ "Content-Type": mime }));
      expect(
        (await serveImageProxy(request("https://images.example.org/a"), "tenant")).status,
      ).toBe(415);
    }
    expect(refusals(lines())).toMatchObject([
      { reason: "MediaType" },
      { reason: "MediaType" },
      { reason: "MediaType" },
    ]);
  });
  it("refuses advertised oversize responses with 413", async () => {
    const lines = logged();
    network(() => image({ "Content-Length": String(IMAGE_MAX_BYTES + 1) }));
    expect((await serveImageProxy(request("https://images.example.org/a"), "tenant")).status).toBe(
      413,
    );
    expect(refusals(lines())).toMatchObject([{ reason: "TooLarge" }]);
  });
  it("terminates an oversize stream even with a lying Content-Length", async () => {
    const lines = logged();
    const cancelled = vi.fn();
    network(
      () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array(IMAGE_MAX_BYTES));
              controller.enqueue(new Uint8Array(1));
            },
            cancel: cancelled,
          }),
          { headers: { "Content-Type": "image/png", "Content-Length": "1" } },
        ),
    );
    const response = await serveImageProxy(request("https://images.example.org/a"), "tenant");
    await expect(response.arrayBuffer()).rejects.toThrow("Image stream refused");
    expect(cancelled).toHaveBeenCalled();
    expect(refusals(lines())).toMatchObject([{ reason: "TooLarge" }]);
  });
  it("returns good images with tenant provenance and only safe response headers", async () => {
    const fetch = network(() =>
      image({
        "Set-Cookie": "tracking=1",
        "X-Remit-Partition": "forged",
        Location: "https://evil.example.org",
      }),
    );
    const response = await serveImageProxy(
      request("https://images.example.org:443/a?tracking=secret", {
        headers: {
          Cookie: "session=private",
          Authorization: "Bearer private",
          Referer: "https://private.example.org",
          "X-Custom": "private",
        },
      }),
      "server-tenant",
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("image bytes");
    expect(response.headers.get("X-Remit-Partition")).toBe("server-tenant");
    expect(response.headers.get("Cache-Control")).toBe("private, max-age=3600");
    expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(response.headers.has("Set-Cookie")).toBe(false);
    expect(response.headers.has("Location")).toBe(false);
    const init = fetch.mock.calls[0]?.[1];
    expect(init?.headers).toEqual({ "User-Agent": "Remit-Image-Proxy/1.0", Accept: "image/*" });
  });
  it("allows HTTP port 80", async () => {
    network();
    const response = await serveImageProxy(request("http://images.example.org:80/a"), "tenant");
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("image bytes");
  });
  it("terminates an image body that stalls after response headers", async () => {
    const lines = logged();
    vi.useFakeTimers();
    const cancelled = vi.fn();
    network(
      () =>
        new Response(new ReadableStream({ cancel: cancelled }), {
          headers: { "Content-Type": "image/png" },
        }),
    );
    const response = await serveImageProxy(request("https://images.example.org/a"), "tenant");
    const body = response.arrayBuffer();
    const assertion = expect(body).rejects.toThrow("Image stream refused");
    await vi.advanceTimersByTimeAsync(15_000);
    await assertion;
    expect(cancelled).toHaveBeenCalledOnce();
    expect(refusals(lines())).toMatchObject([{ reason: "Upstream" }]);
  });

  it("logs host only and suppresses upstream errors containing a full URL", async () => {
    vi.useFakeTimers();
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    network(() => {
      throw new Error("https://images.example.org/private?tracking=secret");
    });
    const pending = serveImageProxy(
      request("https://images.example.org/private?tracking=secret"),
      "tenant",
    );
    await vi.runAllTimersAsync();
    expect((await pending).status).toBe(502);
    const logs = JSON.stringify([...info.mock.calls, ...warn.mock.calls]);
    expect(logs).toContain("images.example.org");
    expect(logs).not.toContain("tracking");
    expect(logs).not.toContain("/private");
    info.mockRestore();
    warn.mockRestore();
  });

  it("rejects the former GET contract without fetching", async () => {
    const fetch = network();
    const response = await serveImageProxy(
      new Request(
        "https://app.remit.test/api/image-proxy?url=https%3A%2F%2Fimages.example.org%2Fa",
      ),
      "tenant",
    );
    expect(response.status).toBe(405);
    expect(response.headers.get("Allow")).toBe("POST");
    expect(fetch).not.toHaveBeenCalled();
  });
  it("fetches the complete destination from the body while the invocation URL stays fixed", async () => {
    const fetch = network();
    const remote =
      "https://images.example.org/private/path?tracking=secret&signature=signed%2Bvalue";
    const incoming = request(remote);
    expect(incoming.method).toBe("POST");
    expect(incoming.url).toBe("https://app.remit.test/api/image-proxy");
    const response = await serveImageProxy(incoming, "tenant");
    expect(await response.text()).toBe("image bytes");
    expect(String(fetch.mock.calls[0]?.[0])).toBe(remote);
  });
  it("requires a body and never reads the destination from the query", async () => {
    const fetch = network();
    const response = await serveImageProxy(
      new Request(
        "https://app.remit.test/api/image-proxy?url=https%3A%2F%2Fimages.example.org%2Fa",
        { method: "POST" },
      ),
      "tenant",
    );
    expect(response.status).toBe(400);
    expect(fetch).not.toHaveBeenCalled();
  });
  it("backs off exponentially and stops after ten transient upstream failures", async () => {
    const lines = logged();
    vi.useFakeTimers();
    const fetch = network(() => new Response(null, { status: 503 }));
    const pending = serveImageProxy(request("https://images.example.org/a"), "tenant");
    for (const delay of [100, 200, 400, 800, 1600, 3200, 6400, 12800, 25600]) {
      await vi.advanceTimersByTimeAsync(delay - 1);
      const attempts = fetch.mock.calls.filter(
        ([input]) => new URL(String(input)).hostname === "images.example.org",
      ).length;
      await vi.advanceTimersByTimeAsync(1);
      expect(
        fetch.mock.calls.filter(
          ([input]) => new URL(String(input)).hostname === "images.example.org",
        ),
      ).toHaveLength(attempts + 1);
    }
    const response = await pending;
    expect(response.status).toBe(502);
    expect(fetch).toHaveBeenCalledTimes(10);
    expect(refusals(lines())).toMatchObject([{ reason: "Upstream" }]);
  });
  it("times out stalled upstream requests and gives up after ten attempts", async () => {
    vi.useFakeTimers();
    let attempts = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
        attempts++;
        return new Promise<Response>((_resolve, reject) =>
          init?.signal?.addEventListener("abort", () => reject(new Error("secret URL"))),
        );
      }),
    );
    const pending = serveImageProxy(request("https://images.example.org/a"), "tenant");
    await vi.runAllTimersAsync();
    expect((await pending).status).toBe(502);
    expect(attempts).toBe(10);
  });
});
