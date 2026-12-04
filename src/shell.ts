import type { Env } from "./env";

// The mail iframe is an allow-same-origin srcdoc, so it inherits this policy:
// mail HTML needs inline styles, and its images come through the image proxy
// or as data: and blob: URLs. The script hash is the pre-paint theme script in
// @remit/web-client's index.html; the client builds its worker from a blob.
export const SHELL_CSP = [
  "default-src 'self'",
  "script-src 'self' 'sha256-Km+swaBadD0MH9a8JN8+9+J1ctb41813uvOazM6oels='",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self'",
  "connect-src 'self'",
  "worker-src 'self' blob:",
  "manifest-src 'self'",
  "frame-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

// Every navigation reaches Assets through here, as does the service worker's
// precache of "/", which then replays the stored header offline.
export const serveShell = async (request: Request, env: Pick<Env, "ASSETS">): Promise<Response> => {
  const asset = await env.ASSETS.fetch(request);
  if (!asset.headers.get("Content-Type")?.startsWith("text/html")) return asset;
  const response = new Response(asset.body, asset);
  response.headers.set("Content-Security-Policy", SHELL_CSP);
  return response;
};
