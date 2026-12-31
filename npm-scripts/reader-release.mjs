import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const READER = "remit-mail/reader";
export const RELEASE_FILE = "reader-release.json";

const RELEASE = /^v\d+\.\d+\.\d+$/;

const run = (command, args) =>
  execFileSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }).trim();
export const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
const readerDependencies = ({ dependencies, devDependencies }) =>
  Object.entries({ ...dependencies, ...devDependencies }).filter(([name]) =>
    name.startsWith("@remit/"),
  );

// Reader tags each package at the commit it was published from, so a release holds the newest
// version that is tagged at or before its commit. The app comes from another repository, and the
// self-hosted web client says which version of it the release holds.
export const versionsOfRelease = (release) => {
  if (!RELEASE.test(release)) throw new Error(`${release} is not a release such as v0.82.1`);
  const clone = mkdtempSync(join(tmpdir(), "reader-"));
  const git = (...args) => run("git", ["-C", clone, ...args]);
  try {
    run("git", [
      ...["clone", "--quiet", "--bare", "--filter=tree:0", "--single-branch", "--branch", release],
      ...[`https://github.com/${READER}`, clone],
    ]);
    // A Publish can be cancelled by the next merge. The release then holds code that is in no
    // package of its commit, and the tags alone would give the version before it.
    const commit = git("rev-parse", `${release}^{commit}`);
    const published = run("gh", [
      "api",
      `repos/${READER}/actions/workflows/publish.yml/runs?head_sha=${commit}&status=success`,
      "--jq=.total_count",
    ]);
    if (published === "0")
      throw new Error(`reader has not published the packages of ${release}; take another release`);
    const tags = git("tag", "--merged", release, "--list", "@remit/*", "--sort=v:refname");
    const web = JSON.parse(git("show", `${release}:packages/web/package.json`));
    return new Map([
      ...tags.split("\n").map((tag) => {
        const at = tag.lastIndexOf("@");
        return [tag.slice(0, at), tag.slice(at + 1)];
      }),
      ...readerDependencies(web),
    ]);
  } finally {
    rmSync(clone, { recursive: true, force: true });
  }
};

const isNewer = (release, than) => release.localeCompare(than, "en", { numeric: true }) > 0;

// Reader installs a release on its testing stage, runs the browser tests there and puts the result
// on the commit of the release. A release has no status while that runs, or when a newer one came first.
const stageOf = (release) =>
  run("gh", [
    ...["api", `repos/${READER}/commits/${release}/status`],
    '--jq=.statuses[] | select(.context == "stage") | .state',
  ]);

/** Why this release can't replace the one before. An older one always can: it is the way back. */
export const refusal = (release, before, stage = stageOf) => {
  if (!isNewer(release, before)) return undefined;
  const state = stage(release);
  if (state === "success") return undefined;
  const why = state
    ? `its status on the testing stage is ${state}, not success`
    : "it has no result from the testing stage, because its tests still run or never ran";
  return `reader ${release} can't replace ${before}: ${why}. Without a version, npm run raise:reader takes the newest green release.`;
};

/** Ends the process when this release can't replace the one before. */
export const checkStage = (release, before) => {
  const refused = refusal(release, before);
  if (!refused) return;
  console.error(refused);
  process.exit(1);
};

export const releasesOfReader = () =>
  run("gh", [
    ...["release", "list", "--repo", READER, "--exclude-drafts", "--exclude-pre-releases"],
    ...["--limit", "1000", "--json", "tagName", "--jq", ".[].tagName"],
  ]).split("\n");

/** The newest release after the one before that is green on the testing stage. */
export const newestGreen = (releases, before, stage = stageOf) =>
  releases
    .filter((release) => RELEASE.test(release) && isNewer(release, before))
    .sort((a, b) => (isNewer(a, b) ? -1 : 1))
    .find((release) => stage(release) === "success");

/** Each package.json of this repository, by its path. */
export const readManifests = () =>
  Object.keys(readJson("package-lock.json").packages)
    .filter((path) => !path.includes("node_modules/"))
    .map((path) => join(path, "package.json"))
    .map((path) => [path, readJson(path)]);

/** Sets every reader package in a package.json to its version in the release. */
export const raiseManifest = (manifest, versions) => {
  for (const field of ["dependencies", "devDependencies"]) {
    for (const [name] of readerDependencies({ [field]: manifest[field] }))
      manifest[field][name] = versions.get(name) ?? manifest[field][name];
  }
  return manifest;
};

/** Every reader package that differs from the release, also one that only another package asks for. */
export const differences = (versions, manifests, lock) => {
  const stated = manifests.flatMap(([path, manifest]) =>
    readerDependencies(manifest).map(([name, version]) => [path, name, version]),
  );
  const packages = Object.entries(lock.packages).flatMap(([path, entry]) => {
    const name = path.match(/(?:^|\/)node_modules\/(@remit\/[^/]+)$/)?.[1];
    return name ? [{ path, name, ...entry }] : [];
  });
  // A release can hold two versions of @remit/ui: that of its app, and an older one that
  // @remit/mcp-server asks for by its exact version.
  const pinned = new Set(
    packages.flatMap((entry) => readerDependencies(entry).map((pin) => pin.join("@"))),
  );
  const installed = packages
    .filter(({ name, version }) => !pinned.has(`${name}@${version}`))
    .map(({ path, name, version }) => [`package-lock.json, ${path}`, name, version]);
  return [...stated, ...installed]
    .filter(([, name, version]) => versions.get(name) !== version)
    .map(
      ([path, name, version]) =>
        `${path}: ${name} is ${version}, the release holds ${versions.get(name) ?? "none"}`,
    );
};

/** Ends the process when a version in this repository differs from the release. */
export const checkRelease = (release, versions) => {
  const found = differences(versions, readManifests(), readJson("package-lock.json"));
  if (found.length > 0) {
    for (const difference of found) console.error(`reader ${release}: ${difference}`);
    console.error(`Run npm run raise:reader -- ${release}`);
    process.exit(1);
  }
  console.log(`Every reader package has the version of reader ${release}`);
};
