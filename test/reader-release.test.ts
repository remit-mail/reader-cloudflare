import assert from "node:assert/strict";
import { test } from "node:test";
import {
  differences,
  newestGreen,
  raiseManifest,
  refusal,
} from "../npm-scripts/reader-release.mjs";

const release = new Map([
  ["@remit/backend", "40.0.1"],
  ["@remit/ui", "0.0.304"],
  ["@remit/spellcheck-engine", "0.0.1"],
]);
const lockOf = (versions: Record<string, string>) => ({
  packages: Object.fromEntries(
    Object.entries(versions).map(([path, version]) => [path, { version }]),
  ),
});

test("a raise sets every reader package and leaves the others", () => {
  const manifest = {
    dependencies: { "@remit/backend": "39.0.0", zod: "^4.6.7" },
    devDependencies: { "@remit/ui": "^0.0.264" },
  };
  assert.deepEqual(raiseManifest(manifest, release), {
    dependencies: { "@remit/backend": "40.0.1", zod: "^4.6.7" },
    devDependencies: { "@remit/ui": "0.0.304" },
  });
});

test("a version changed by hand is found, in each package.json and in the lockfile", () => {
  const manifests = [
    ["package.json", { dependencies: { "@remit/backend": "40.0.0", zod: "4.0.0" } }],
    ["packages/login/package.json", { devDependencies: { "@remit/ui": "^0.0.304" } }],
    ["e2e/package.json", { dependencies: { "@remit/unknown": "1.0.0" } }],
  ];
  const lock = lockOf({
    "packages/login": "0.0.0",
    "node_modules/@remit/backend": "40.0.1",
    "node_modules/@remit/backend/node_modules/undici": "1.0.0",
    "node_modules/@remit/spellcheck-engine": "0.0.2",
    "packages/login/node_modules/@remit/ui": "0.0.264",
  });
  assert.deepEqual(differences(release, manifests, lock), [
    "package.json: @remit/backend is 40.0.0, the release holds 40.0.1",
    "packages/login/package.json: @remit/ui is ^0.0.304, the release holds 0.0.304",
    "e2e/package.json: @remit/unknown is 1.0.0, the release holds none",
    "package-lock.json, node_modules/@remit/spellcheck-engine: @remit/spellcheck-engine is 0.0.2, the release holds 0.0.1",
    "package-lock.json, packages/login/node_modules/@remit/ui: @remit/ui is 0.0.264, the release holds 0.0.304",
  ]);
});

test("a second version belongs to the release when a reader package pins it", () => {
  const lock = {
    packages: {
      "node_modules/@remit/backend": {
        version: "40.0.1",
        dependencies: { "@remit/ui": "0.0.285" },
      },
      "node_modules/@remit/ui": { version: "0.0.285" },
      "packages/web/node_modules/@remit/ui": { version: "0.0.304" },
      "packages/login/node_modules/@remit/ui": { version: "0.0.264" },
    },
  };
  assert.deepEqual(differences(release, [], lock), [
    "package-lock.json, packages/login/node_modules/@remit/ui: @remit/ui is 0.0.264, the release holds 0.0.304",
  ]);
});

const states: Record<string, string> = {
  "v0.82.1": "failure",
  "v0.82.2": "success",
  "v0.82.9": "success",
  "v0.82.10": "success",
  "v0.82.11": "pending",
  "v0.83.0": "failure",
};
const stage = (release: string) => states[release] ?? "";

test("only a green release can replace an older one", () => {
  assert.equal(refusal("v0.82.10", "v0.82.9", stage), undefined);
  assert.match(refusal("v0.83.0", "v0.82.2", stage) ?? "", /v0\.83\.0 .* is failure, not success/);
  assert.match(refusal("v0.82.11", "v0.82.2", stage) ?? "", /is pending, not success/);
  assert.match(refusal("v0.82.3", "v0.82.2", stage) ?? "", /v0\.82\.3 .* has no result/);
});

test("the same release and the way back need no green one, and don't ask for it", () => {
  const unasked = () => assert.fail("asked for the stage status");
  assert.equal(refusal("v0.82.1", "v0.82.1", unasked), undefined);
  assert.equal(refusal("v0.82.1", "v0.82.10", unasked), undefined);
});

test("the newest green release is found in any order, past red and untested ones", () => {
  const releases = ["v0.82.9", "v0.83.0", "cli", "v0.82.10", "v0.82.12", "v0.82.11", "v0.82.2"];
  assert.equal(newestGreen(releases, "v0.82.1", stage), "v0.82.10");
  assert.equal(newestGreen(releases, "v0.82.10", stage), undefined);
});
