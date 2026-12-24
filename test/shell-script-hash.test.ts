import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { it } from "node:test";
import { START_CARD_SCRIPT_HASH, THEME_SCRIPT_HASH } from "../src/shell";

it("pins the hashes of the web client's inline scripts, which Vite emits verbatim", () => {
  const html = readFileSync(
    new URL("./index.html", import.meta.resolve("@remit/web-client/vite-preset")),
    "utf8",
  );
  const hashes = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(
    ([, body]) => `'sha256-${createHash("sha256").update(body).digest("base64")}'`,
  );
  assert.deepEqual(hashes, [THEME_SCRIPT_HASH, START_CARD_SCRIPT_HASH]);
});
