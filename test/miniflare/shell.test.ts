import { expect, it } from "vitest";
import type { Env } from "../../src/env";
import worker from "../../src/index";
import { shellCsp } from "../../src/shell";

it("serves the shell and its deep links with the CSP", async () => {
  const env = {
    LOGIN_ORIGIN: "https://login.remit.test",
    ASSETS: {
      fetch: async () =>
        new Response("<!doctype html>", { headers: { "Content-Type": "text/html" } }),
    },
  } as unknown as Env;
  for (const path of ["/", "/mail/inbox"]) {
    const response = await worker.fetch(new Request(`https://app.remit.test${path}`), env);
    expect(response.headers.get("Content-Security-Policy")).toBe(
      shellCsp("https://app.remit.test", "https://login.remit.test"),
    );
  }
});
