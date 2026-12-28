import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import web from "../packages/web/vite.config.ts";
import { calendarFeed } from "./fixtures/calendar-feeds.ts";

export default defineConfig(async () => ({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./test/wrangler.jsonc" },
      miniflare: {
        outboundService: (request) => {
          const url = new URL(request.url);
          // The request is of miniflare's own class, which fetch takes only beside its address.
          if (url.hostname === "calendar.example") return calendarFeed(url);
          // The address the jobs Worker asks where it runs.
          if (url.hostname === "cloudflare.com") return new Response("fl=1\ncolo=AMS\n");
          return fetch(url, request);
        },
        bindings: {
          PLAINTEXT_MAIL_HOSTS: "127.0.0.1",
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
    include: ["test/miniflare/*.test.ts", "test/providers/miniflare/*.test.ts"],
    globalSetup: ["./test/fixtures/mail-server.ts"],
    setupFiles: ["./test/miniflare-setup.ts"],
  },
}));
