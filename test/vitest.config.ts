import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import web from "../packages/web/vite.config.ts";

export default defineConfig(async () => ({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./test/wrangler.jsonc" },
      miniflare: {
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
  },
}));
