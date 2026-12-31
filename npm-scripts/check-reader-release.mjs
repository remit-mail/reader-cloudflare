import { execFileSync } from "node:child_process";
import {
  checkRelease,
  checkStage,
  RELEASE_FILE,
  readJson,
  versionsOfRelease,
} from "./reader-release.mjs";

const { release } = readJson(RELEASE_FILE);
checkRelease(release, versionsOfRelease(release));

// CI checks a pull request out as its merge into the base, so the first parent holds the release
// before it. Only a pull request that raises the release needs a green one.
if (process.env.GITHUB_EVENT_NAME === "pull_request") {
  const base = execFileSync("git", ["show", `HEAD^1:${RELEASE_FILE}`], { encoding: "utf8" });
  checkStage(release, JSON.parse(base).release);
}
