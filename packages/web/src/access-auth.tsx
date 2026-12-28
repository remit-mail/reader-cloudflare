import type { AuthProvider } from "@remit/web-client/auth/provider";

const LOGIN_ORIGIN: string = import.meta.env.VITE_LOGIN_ORIGIN;
export const SECURITY_URL = `${LOGIN_ORIGIN}/security`;
const RENEWAL_KEY = "remit-access-renewal-at";
const RENEWAL_GUARD_MS = 60_000;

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
  url.searchParams.delete("reauth");
  window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
};

const renewOnce = (): boolean => {
  try {
    const last = Number(window.sessionStorage.getItem(RENEWAL_KEY) ?? "0");
    const elapsed = Date.now() - last;
    if (elapsed >= 0 && elapsed < RENEWAL_GUARD_MS) return false;
    window.sessionStorage.setItem(RENEWAL_KEY, String(Date.now()));
  } catch {
    return false;
  }
  window.location.replace(renewalUrl());
  return true;
};

// Ask first whether the Worker is there, because the form leaves the page: it refuses a GET
// with 403. `sessionFetch` lets nothing through while the app signs out.
const signOut = async (): Promise<void> => {
  const { status } = await fetch("/signout", { cache: "no-store" });
  if (status !== 403) throw new Error(`Sign-out answered ${status}`);
  const form = document.createElement("form");
  form.method = "post";
  form.action = "/signout";
  document.body.append(form);
  form.submit();
  // The app would remove `remit-signing-out` when this resolves. The answer to the form does it,
  // so without that answer the next start signs out again.
  await new Promise<never>(() => {});
};

export const accessAuthProvider: AuthProvider = {
  renewOnce,
  signOut,
  signInUrl: "/?reauth=1",
  configure: () => {},
  getToken: async () => null,
  Account: ({ children }) => <>{children({ email: null, signOut })}</>,
};
