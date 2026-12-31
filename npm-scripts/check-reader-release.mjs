import { checkRelease, RELEASE_FILE, readJson, versionsOfRelease } from "./reader-release.mjs";

const { release } = readJson(RELEASE_FILE);
checkRelease(release, versionsOfRelease(release));
