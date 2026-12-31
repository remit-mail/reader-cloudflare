import assert from "node:assert/strict";
import { test } from "node:test";
import { differences, raiseManifest } from "../npm-scripts/reader-release.mjs";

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
