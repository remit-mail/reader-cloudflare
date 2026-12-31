import { webClientPreset } from "@remit/web-client/vite-preset";
import { defineConfig } from "vite";
import { copyMcpPageAssets } from "../../npm-scripts/mcp-pages.ts";
import reader from "../../reader-release.json" with { type: "json" };
import { QUOTE_MAX_BYTES } from "../../src/api/host-limits.ts";
import { commit } from "../../src/commit.ts";
import navigationDenylist from "./navigation-denylist.json" with { type: "json" };

export default defineConfig(
  webClientPreset({
    entry: "src/main.tsx",
    commit,
    release: reader.release,
    pwa: {
      enabled: true,
      navigationDenylist,
      beforePrecache: copyMcpPageAssets,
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
