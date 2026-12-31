import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CALENDAR_FAMILY, FAMILY_OF } from "../src/queue/routing.ts";
import { PROD, STAGES } from "./stages.mjs";

const root = join(import.meta.dirname, "..");
const migrations = join(root, "migrations", "mail");

// Raise this when the mail jobs or the sends of two releases may not mix and nothing else below changed.
const RULE = 2;

// What a mail job and the tenant object it works on must agree on: the tables, the form of
// the SQL calls, the events on the queues and the Worker that runs the jobs. A calendar job
// never calls the tenant object, so its events are left out.
const agreedOn = () => ({
  rule: RULE,
  migrations: readdirSync(migrations, { recursive: true })
    .filter((path) => path.endsWith(".sql"))
    .sort()
    .map((path) => [path, readFileSync(join(migrations, path), "utf8")]),
  calls: readFileSync(join(root, "src", "mail", "mail-sql.ts"), "utf8"),
  events: Object.entries(FAMILY_OF)
    .filter(([, family]) => family !== CALENDAR_FAMILY)
    .sort(),
  mailJobs: STAGES[PROD].mailJobs,
});

export const mailContractOf = (agreed = agreedOn()) =>
  createHash("sha256").update(JSON.stringify(agreed)).digest("hex");
