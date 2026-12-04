// Checks the top-level run_worker_first in wrangler.jsonc, which may hold only literal paths and
// terminal /* rules, against the literal lists in packages/web/vite.config.ts and infra/access-public.tf:
// - each literal path, and one extensionless probe under each /* rule, is no app navigation per the
//   installed isAppNavigation with the vite navigationDenylist; other paths under a /* rule go unchecked;
// - every navigationDenylist entry and every Access public path is run_worker_first.
// Paths isAppRequest already excludes, such as /signout, need Worker-first and Access entries only.
// The protocol treats /mcp, /consent, /device and /apps as subtrees; Worker-first takes them exactly.
import { readFileSync } from "node:fs";
import { isAppNavigation } from "../node_modules/@remit/web-client/dist/src/lib/pwa-protocol.js";
import { readJsonc, WRANGLER_CONFIG } from "./wrangler-config.mjs";

const problems = [];
const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const shape = (path, pattern) => {
  const match = read(path).match(pattern);
  if (match === null)
    throw new Error(`check:host-paths: ${path} no longer has the shape ${pattern}`);
  return match[1];
};

const rules = readJsonc(WRANGLER_CONFIG).assets.run_worker_first;
for (const rule of rules) {
  if (!/^\/[^*!]*(?:\/\*)?$/.test(rule)) {
    problems.push(`run_worker_first ${rule} is neither a literal path nor a terminal /* rule`);
  }
}
const workerFirst = (path) =>
  rules.some((rule) => (rule.endsWith("/*") ? path.startsWith(rule.slice(0, -1)) : path === rule));

const denylist = shape("packages/web/vite.config.ts", /navigationDenylist: \[([^\]]*)\]/)
  .split(",")
  .map((element) => element.trim())
  .filter((element) => element !== "")
  .map((element) => {
    if (!/^"[^"\\]*"$/.test(element)) {
      throw new Error(
        `check:host-paths: navigationDenylist element ${element} is not a string literal`,
      );
    }
    return JSON.parse(element);
  });
const publicPaths = [
  ...shape(
    "infra/access-public.tf",
    /^ {2}public_paths = concat\(\[\n((?: {4}"\$\{var\.app_hostname\}\/[^"$]*",\n)*) {2}\], \[for path in keys\(jsondecode\(file\("\$\{path\.module\}\/\.\.\/src\/pwa-assets\.json"\)\)\) : "\$\{var\.app_hostname\}\$\{path\}"\]\)\n/m,
  ).matchAll(/\}(\/[^"]*)"/g),
].map(([, path]) => path);
publicPaths.push(...Object.keys(JSON.parse(read("src/pwa-assets.json"))));

for (const rule of rules) {
  if (isAppNavigation(new URL(rule.replace(/\*$/, "probe"), "https://host"), denylist)) {
    problems.push(`run_worker_first ${rule} is an app navigation; add it to navigationDenylist`);
  }
}
for (const [list, path] of [
  ...denylist.map((path) => ["navigationDenylist", path]),
  ...publicPaths.map((path) => ["Access public path", path]),
]) {
  if (!workerFirst(path)) problems.push(`${list} ${path} is not run_worker_first`);
}

if (problems.length > 0) {
  for (const problem of problems) console.error(`check:host-paths: ${problem}`);
  process.exit(1);
}
console.log(
  `check:host-paths: run_worker_first agrees with pwa-protocol, navigationDenylist and ${publicPaths.length} Access public paths`,
);
