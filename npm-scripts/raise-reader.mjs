import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import {
  checkRelease,
  RELEASE_FILE,
  raiseManifest,
  readManifests,
  versionsOfRelease,
} from "./reader-release.mjs";

const [release] = process.argv.slice(2);
if (!release) {
  console.error("usage: npm run raise:reader -- <release of reader, such as v0.82.1>");
  process.exit(1);
}

const versions = versionsOfRelease(release);
const write = (path, value) => writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
for (const [path, manifest] of readManifests()) write(path, raiseManifest(manifest, versions));
write(RELEASE_FILE, { release });

const install = spawnSync("npm", ["install", "--no-audit", "--no-fund"], { stdio: "inherit" });
if (install.status !== 0) process.exit(1);
checkRelease(release, versions);
