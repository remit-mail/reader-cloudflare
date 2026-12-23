import assert from "node:assert/strict";
import { it, mock } from "node:test";
import { discoverSettings } from "../node_modules/@remit/web-client/dist/src/lib/autodiscovery.js";
import type { Env } from "../src/env";
import { serveShell } from "../src/shell";

it("lets the web client look up mail server settings, and nothing else outside", async () => {
  const lookup = mock.method(globalThis, "fetch", async () => new Response(null, { status: 404 }));
  await discoverSettings("someone@provider.test");
  lookup.mock.restore();
  assert.equal(
    lookup.mock.calls[0]?.arguments[0],
    "https://autoconfig.thunderbird.net/v1.1/provider.test",
  );

  const shell = await serveShell(new Request("https://app.remit.test/"), {
    ASSETS: {
      fetch: async () => new Response("", { headers: { "Content-Type": "text/html" } }),
    } as unknown as Env["ASSETS"],
    LOGIN_ORIGIN: "https://login.remit.test",
  });
  const connectSrc = shell.headers
    .get("Content-Security-Policy")
    ?.split("; ")
    .find((directive) => directive.startsWith("connect-src "));
  assert.equal(connectSrc, "connect-src 'self' https://autoconfig.thunderbird.net/v1.1/");
});
