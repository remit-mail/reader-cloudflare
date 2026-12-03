import type { Env } from "./env";

export const SIGN_OUT_PATH = "/signout";

/**
 * Not "cookies": that directive clears the whole registrable domain, which
 * would drop the login session before the login Worker's sign-out revokes it.
 * Access clears its own cookie at the end of the chain. Not "storage" either:
 * the in-app wipe owns IndexedDB and Cache Storage, and "storage" would also
 * erase this browser's offline opt-in choice.
 */
export const serveSignOut = (request: Request, env: Pick<Env, "LOGIN_ORIGIN">): Response => {
  if (request.method !== "POST" || request.headers.get("origin") !== new URL(request.url).origin) {
    return new Response(null, { status: 403 });
  }
  return new Response(null, {
    status: 303,
    headers: {
      location: `${env.LOGIN_ORIGIN}/sign-out`,
      "clear-site-data": '"cache"',
      "cache-control": "no-store",
    },
  });
};
