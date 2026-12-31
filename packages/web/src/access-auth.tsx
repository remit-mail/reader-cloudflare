import type { AuthProvider } from "@remit/web-client/auth/provider";

const LOGIN_ORIGIN: string = import.meta.env.VITE_LOGIN_ORIGIN;
export const SECURITY_URL = `${LOGIN_ORIGIN}/security`;
const RENEWAL_GUARD_MS = 60_000;
let renewedAt = 0;

const renewalUrl = (): string => {
  const url = new URL(window.location.href);
  url.searchParams.set("reauth", "1");
  return `${url.pathname}${url.search}${url.hash}`;
};

/**
 * `reauth=1` only steers one navigation past the service worker to Access.
 * Once this document has loaded from the network it has done its job, so a
 * later reload, such as the update coordinator recovering this document, gets
 * the worker's shell instead of another network document (#223).
 */
export const dropRenewalMarker = (): void => {
  const url = new URL(window.location.href);
  if (url.searchParams.get("reauth") !== "1") return;
  renewedAt = Date.now();
  url.searchParams.delete("reauth");
  window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
};

// The app signs out and removes the saved mail when this answers false. Only a renewal that came
// back from Access counts: when its sign-in page is down, nobody said that the session is over.
const renewOnce = (): boolean => {
  if (Date.now() - renewedAt < RENEWAL_GUARD_MS) return false;
  window.location.replace(renewalUrl());
  return true;
};

// Only asks whether the Worker is there: it refuses a GET with 403. The app then empties the
// browser, and the form leaves the page.
const signOut = async (): Promise<void> => {
  const { status } = await fetch("/signout", { cache: "no-store" });
  if (status !== 403) throw new Error(`Sign-out answered ${status}`);
};

const afterSignOut = (): void => {
  const form = document.createElement("form");
  form.method = "post";
  form.action = "/signout";
  document.body.append(form);
  form.submit();
};

export const accessAuthProvider: AuthProvider = {
  renewOnce,
  signOut,
  afterSignOut,
  signInUrl: "/?reauth=1",
  configure: () => {},
  getToken: async () => null,
  Account: ({ children }) => <>{children({ email: null, signOut })}</>,
};
