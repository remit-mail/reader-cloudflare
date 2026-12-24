import { copyFileSync, mkdirSync, readdirSync } from "node:fs";
import { dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { STYLESHEET_PATH } from "@remit/mcp-server/app";

const PAGE_ASSET_EXTENSIONS = new Set([".css", ".woff2"]);

const source = dirname(fileURLToPath(import.meta.resolve("@remit/mcp-server/pages.css")));
export const copyMcpPageAssets = async (outDir: string): Promise<void> => {
  // The stylesheet loads its fonts from the folder it is in.
  const target = join(outDir, dirname(STYLESHEET_PATH));
  mkdirSync(target, { recursive: true });
  const copied = readdirSync(source).filter((name) => PAGE_ASSET_EXTENSIONS.has(extname(name)));
  for (const name of copied) copyFileSync(join(source, name), join(target, name));
  console.log(`copied ${copied.length} MCP page assets into ${target}`);
};
