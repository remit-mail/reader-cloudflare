import { expect, it } from "vitest";
import type { Env } from "../../src/env";
import worker from "../../src/index";
import { SHELL_CSP } from "../../src/shell";

it("serves the app shell with the CSP", async () => {
  const env = {
    ASSETS: {
      fetch: async () =>
        new Response("<!doctype html>", { headers: { "Content-Type": "text/html" } }),
    },
  } as unknown as Env;
  const response = await worker.fetch(new Request("https://app.remit.test/mail/inbox"), env);
  expect(response.headers.get("Content-Security-Policy")).toBe(SHELL_CSP);
  expect(SHELL_CSP).toContain("frame-ancestors 'none'");
});
