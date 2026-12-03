import type { Env } from "./env";

/** The service worker never answers this path, so the navigation reaches the Worker. */
export const SIGN_OUT_PATH = "/signout";

/**
 * An explicit sign-out wipes this origin's offline data (#242): the HTTP cache,
 * then IndexedDB, Cache Storage and the service worker. Cookies stay out: the
 * directive clears the whole registrable domain, which would drop the login
 * session before its own sign-out revokes it; Access clears its cookie at the
 * end of the chain this redirect starts.
 */
export const serveSignOut = (env: Pick<Env, "LOGIN_ORIGIN">): Response =>
  new Response(null, {
    status: 302,
    headers: {
      location: `${env.LOGIN_ORIGIN}/sign-out`,
      "clear-site-data": '"cache", "storage"',
      "cache-control": "no-store",
    },
  });
