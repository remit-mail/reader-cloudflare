// The host paths agree when the service worker hands a navigation to every top-level run_worker_first
// path in wrangler.jsonc to the server (isAppNavigation of @remit/web-client with the vite
// navigationDenylist is false), and every navigationDenylist entry and every Access public path in
// infra/access-public.tf is run_worker_first.
import { readFileSync } from "node:fs";
import { isAppNavigation } from "../node_modules/@remit/web-client/dist/src/lib/pwa-protocol.js";
import { readJsonc, WRANGLER_CONFIG } from "./wrangler-config.mjs";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const workerFirst = readJsonc(WRANGLER_CONFIG).assets.run_worker_first;
const denylist = [
  ...read("packages/web/vite.config.ts")
    .match(/navigationDenylist: \[([^\]]*)\]/)[1]
    .matchAll(/"([^"]*)"/g),
].map(([, path]) => path);
const publicPaths = [
  ...[...read("infra/access-public.tf").matchAll(/"\$\{var\.app_hostname\}(\/[^"]*)"/g)].map(
    ([, path]) => path,
  ),
  ...Object.keys(JSON.parse(read("src/pwa-assets.json"))),
];

// A pattern ending in /* covers everything under its prefix; any other pattern covers itself.
const covers = (pattern, path) =>
  pattern.endsWith("/*") ? path.startsWith(pattern.slice(0, -1)) : path === pattern;

const problems = [];
for (const pattern of workerFirst) {
  if (isAppNavigation(new URL(pattern.replace(/\*$/, "probe"), "https://host"), denylist)) {
    problems.push(`run_worker_first ${pattern} is an app navigation; add it to navigationDenylist`);
  }
}
for (const [list, path] of [
  ...denylist.map((path) => ["navigationDenylist", path]),
  ...publicPaths.map((path) => ["Access public path", path]),
]) {
  if (!workerFirst.some((pattern) => covers(pattern, path))) {
    problems.push(`${list} ${path} is not run_worker_first`);
  }
}

if (problems.length > 0) {
  for (const problem of problems) console.error(`check:host-paths: ${problem}`);
  process.exit(1);
}
console.log(
  `check:host-paths: run_worker_first agrees with pwa-protocol, navigationDenylist and ${publicPaths.length} Access public paths`,
);
