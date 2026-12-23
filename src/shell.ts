import { isAppNavigation } from "../node_modules/@remit/web-client/dist/src/lib/pwa-protocol.js";
import navigationDenylist from "../packages/web/navigation-denylist.json";
import type { Env } from "./env";

// The pre-paint theme script inline in @remit/web-client's index.html.
// test/shell-script-hash.test.ts fails when the template's script changes.
export const THEME_SCRIPT_HASH = "'sha256-Km+swaBadD0MH9a8JN8+9+J1ctb41813uvOazM6oels='";

// Scripts come only from the built bundle and the runtime config, never from
// /content/, which serves sender-controlled bytes. The mail iframe is an
// allow-same-origin srcdoc, so it inherits this policy: mail HTML needs inline
// styles, and its images come through the image proxy or as data: and blob:
// URLs. Sign-out posts to /signout, which redirects to the login Worker.
// Adding an account looks up the mail server settings of the address's domain
// in Mozilla's database, straight from the browser.
const shellCsp = (origin: string, loginOrigin: string): string =>
  [
    "default-src 'self'",
    `script-src ${origin}/assets/ ${origin}/config.js ${THEME_SCRIPT_HASH}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "connect-src 'self' https://autoconfig.thunderbird.net/v1.1/",
    "worker-src 'self'",
    "manifest-src 'self'",
    "frame-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    `form-action 'self' ${loginOrigin}`,
    "frame-ancestors 'none'",
  ].join("; ");

// A missing app route gets the shell under the service worker's own offline
// rule, checked on the pathname alone so ?reauth=1 links get it too; any other
// miss keeps its 404. The precache of "/" stores the header and replays it offline.
export const serveShell = async (
  request: Request,
  env: Pick<Env, "ASSETS" | "LOGIN_ORIGIN">,
): Promise<Response> => {
  const url = new URL(request.url);
  const found = await env.ASSETS.fetch(request);
  const asset =
    found.status === 404 &&
    request.headers.get("Sec-Fetch-Mode") === "navigate" &&
    isAppNavigation(new URL(url.pathname, url.origin), navigationDenylist)
      ? await env.ASSETS.fetch(new Request(new URL("/", url), request))
      : found;
  if (!asset.headers.get("Content-Type")?.startsWith("text/html")) return asset;
  const response = new Response(asset.body, asset);
  response.headers.set("Content-Security-Policy", shellCsp(url.origin, env.LOGIN_ORIGIN));
  return response;
};
