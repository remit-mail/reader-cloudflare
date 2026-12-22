import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import web from "../packages/web/vite.config.ts";

// The vitest plugin wraps the objects of the Worker under test and words a missing
// method its own way, so the object without mailSql lives in a plain Worker.
const oldAppWorker = {
  name: "old-app",
  modules: true,
  compatibilityDate: "2026-10-01",
  script: `import { DurableObject } from "cloudflare:workers";
    export class OldTenantMail extends DurableObject {}
    export default {};`,
  durableObjects: { OLD_TENANT_MAIL: { className: "OldTenantMail", useSQLite: true } },
};

export default defineConfig(async () => ({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./test/wrangler.jsonc" },
      miniflare: {
        workers: [oldAppWorker],
        durableObjects: {
          OLD_TENANT_MAIL: { className: "OldTenantMail", scriptName: "old-app" },
        },
        bindings: {
          TEST_MIGRATIONS: await readD1Migrations({
            migrationsDir: "migrations",
            migrationsPattern: "migrations/{*.sql,*/migration.sql}",
          }),
        },
      },
    }),
  ],
  test: {
    // The build the web bundle carries, for the test of the Worker's build header.
    provide: { webBuild: JSON.parse(web.define?.__APP_SHA__) },
    include: ["test/miniflare/*.test.ts"],
    setupFiles: ["./test/miniflare-setup.ts"],
    // A tenant object fills its search index in an alarm, which can log after its test
    // file has ended. Relayed through vitest, that late line fails the run.
    disableConsoleIntercept: true,
  },
}));
