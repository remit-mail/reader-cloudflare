import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mailContractOf } from "./mail-contract.mjs";

const commit =
  process.env.WORKERS_CI_COMMIT_SHA ||
  execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();

// Only a release has a build time: `wrangler dev` builds again whenever this file changes.
const builtAt = process.env.WORKERS_CI === "1" ? Date.now() : 0;

const target = new URL("../src/commit.ts", import.meta.url);
const source = `export const commit = ${JSON.stringify(commit)};
export const builtAt = ${builtAt};
export const mailContract = ${JSON.stringify(mailContractOf())};
`;

if (!existsSync(target) || readFileSync(target, "utf8") !== source) writeFileSync(target, source);
