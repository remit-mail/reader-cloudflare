import { webClientPreset } from "@remit/web-client/vite-preset";
import { defineConfig } from "vite";
import { addCalendarSizeHint } from "../../npm-scripts/calendar-size-hint.ts";
import { copyMcpPageAssets } from "../../npm-scripts/mcp-pages.ts";
import { QUOTE_MAX_BYTES } from "../../src/api/host-limits.ts";
import { commit } from "../../src/commit.ts";
import navigationDenylist from "./navigation-denylist.json" with { type: "json" };

export default defineConfig(
  webClientPreset({
    entry: "src/main.tsx",
    commit,
    pwa: {
      enabled: true,
      navigationDenylist,
      beforePrecache: async (outDir) => {
        await copyMcpPageAssets(outDir);
        addCalendarSizeHint(outDir);
      },
    },
    runtimeConfig: {
      apiUrl: "/api",
      externalImageProxyUrl: "/api/image-proxy",
      betterAuthEnabled: false,
      rum: { appMonitorId: "" },
      disableDevtools: true,
      issuesUrl: "https://github.com/remit-mail/reader-cloudflare/issues/new",
      updateMode: "managed",
      quoteMaxBytes: QUOTE_MAX_BYTES,
    },
  }),
);
