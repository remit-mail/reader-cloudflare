import { configLiterals, fetchBuildsDeployConfig } from "./deploy-config.mjs";
import { failOnHits, scanRepo } from "./scan-no-config.mjs";

const builds = fetchBuildsDeployConfig();
if (!builds.fetched)
  console.log(`check:no-config: ${builds.reason}; scanning without deploy config values`);
const literals = builds.fetched ? configLiterals(builds.config) : [];
const scan = scanRepo(literals);
failOnHits(scan);
console.log(
  `check:no-config: ${scan.files} files carry no deployment value${builds.fetched ? `, including the ${literals.length} in ${builds.source}` : ""}`,
);
