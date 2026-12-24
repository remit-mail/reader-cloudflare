import { copyFileSync, mkdirSync, readdirSync } from "node:fs";
import { dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";

const PAGE_ASSET_EXTENSIONS = new Set([".css", ".woff2"]);

const source = dirname(fileURLToPath(import.meta.resolve("@remit/mcp-server/pages.css")));
export const copyMcpPageAssets = async (outDir: string): Promise<void> => {
  // The folder of the package's STYLESHEET_PATH. Vite can't import that: `./app` pulls in packages that ship TypeScript.
  const target = join(outDir, "mcp/assets");
  mkdirSync(target, { recursive: true });
  const copied = readdirSync(source).filter((name) => PAGE_ASSET_EXTENSIONS.has(extname(name)));
  for (const name of copied) copyFileSync(join(source, name), join(target, name));
  console.log(`copied ${copied.length} MCP page assets into ${target}`);
};
