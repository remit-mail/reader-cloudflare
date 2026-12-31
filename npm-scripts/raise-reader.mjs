import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import {
  checkRelease,
  checkStage,
  newestGreen,
  RELEASE_FILE,
  raiseManifest,
  readJson,
  readManifests,
  releasesOfReader,
  versionsOfRelease,
} from "./reader-release.mjs";

const { release: before } = readJson(RELEASE_FILE);
const release = process.argv[2] ?? newestGreen(releasesOfReader(), before);
if (!release) {
  console.error(`No release of reader after ${before} is green on the testing stage`);
  process.exit(1);
}

const versions = versionsOfRelease(release);
checkStage(release, before);
const write = (path, value) => writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
for (const [path, manifest] of readManifests()) write(path, raiseManifest(manifest, versions));
write(RELEASE_FILE, { release });

const install = spawnSync("npm", ["install", "--no-audit", "--no-fund"], { stdio: "inherit" });
if (install.status !== 0) process.exit(1);
checkRelease(release, versions);
