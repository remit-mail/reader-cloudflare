// Checks the top-level run_worker_first in wrangler.jsonc, which may hold only literal paths and
// terminal /* rules, against packages/web/navigation-denylist.json and the Access public paths
// (infra/public-paths.json plus the src/pwa-assets.json keys):
// - each literal path, and one extensionless probe under each /* rule, is no app navigation per the
//   installed isAppNavigation with the navigation denylist; other paths under a /* rule go unchecked;
// - every navigation denylist entry and every Access public path is run_worker_first.
// Paths isAppRequest already excludes, such as /signout, need Worker-first and Access entries only.
// The protocol treats /mcp, /consent, /device and /apps as subtrees; Worker-first does so for /mcp only.

import publicPaths from "../infra/public-paths.json" with { type: "json" };
import { isAppNavigation } from "../node_modules/@remit/web-client/dist/src/lib/pwa-protocol.js";
import navigationDenylist from "../packages/web/navigation-denylist.json" with { type: "json" };
import pwaAssets from "../src/pwa-assets.json" with { type: "json" };
import { readJsonc, WRANGLER_CONFIG } from "./wrangler-config.mjs";

// The Worker serves the shell first for its headers, and the service worker still serves it.
// isAppNavigation refuses /index.html for its dot, so these are exempt, not asserted navigations.
const SHELL_PATHS = ["/", "/index.html"];

const problems = [];
const rules = readJsonc(WRANGLER_CONFIG).assets.run_worker_first;
for (const rule of rules) {
  if (!/^\/[^*!]*(?:\/\*)?$/.test(rule)) {
    problems.push(`run_worker_first ${rule} is neither a literal path nor a terminal /* rule`);
  }
  if (
    !SHELL_PATHS.includes(rule) &&
    isAppNavigation(new URL(rule.replace(/\*$/, "probe"), "https://host"), navigationDenylist)
  ) {
    problems.push(
      `run_worker_first ${rule} is an app navigation; add it to navigation-denylist.json`,
    );
  }
}
const workerFirst = (path) =>
  rules.some((rule) => (rule.endsWith("/*") ? path.startsWith(rule.slice(0, -1)) : path === rule));
const accessPaths = [...publicPaths, ...Object.keys(pwaAssets)];
for (const [list, path] of [
  ...navigationDenylist.map((path) => ["navigation denylist", path]),
  ...accessPaths.map((path) => ["Access public path", path]),
]) {
  if (!workerFirst(path)) problems.push(`${list} ${path} is not run_worker_first`);
}

if (problems.length > 0) {
  for (const problem of problems) console.error(`check:host-paths: ${problem}`);
  process.exit(1);
}
console.log(
  `check:host-paths: run_worker_first agrees with pwa-protocol, the navigation denylist and ${accessPaths.length} Access public paths`,
);
