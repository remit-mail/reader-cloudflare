import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { it } from "node:test";
import { THEME_SCRIPT_HASH } from "../src/shell";

it("pins the hash of the web client's inline script, which Vite emits verbatim", () => {
  const html = readFileSync(
    new URL(import.meta.resolve("@remit/web-client/vite-preset")).pathname.replace(
      /vite-preset\.js$/,
      "index.html",
    ),
    "utf8",
  );
  const hashes = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(
    ([, body]) => `'sha256-${createHash("sha256").update(body).digest("base64")}'`,
  );
  assert.deepEqual(hashes, [THEME_SCRIPT_HASH]);
});
