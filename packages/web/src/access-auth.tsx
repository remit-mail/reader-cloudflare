import { client } from "@remit/api-http-client/client.gen.ts";
import { AuthCard, AuthHero, Banner, Button, ButtonLink } from "@remit/ui";
import type { AuthAccountProps, AuthProvider } from "@remit/web-client/auth/provider";
import { reportClientError } from "@remit/web-client/client-errors";
import {
  checkSession,
  getOfflineRuntime,
  type OfflineState,
  signedOutAt,
} from "@remit/web-client/offline";
import { type ReactNode, useEffect, useState, useSyncExternalStore } from "react";

const IDENTITY_URL = "/cdn-cgi/access/get-identity";
const LOGIN_ORIGIN: string = import.meta.env.VITE_LOGIN_ORIGIN;
const SIGN_OUT_URL = "/signout";
export const SECURITY_URL = `${LOGIN_ORIGIN}/security`;
export const PEOPLE_URL = `${LOGIN_ORIGIN}/admin`;
export const SESSION_URL = "/api/session";
const RENEWAL_KEY = "remit-access-renewal-at";
const RENEWAL_GUARD_MS = 60_000;
const EXPIRY_REPORT_KEY = "remit-access-expiry-report";
const SIGNED_OUT_AT_KEY = "remit-signed-out-at";
const LOGIN_SIGNED_OUT_PARAM = "signed-out";
const READ_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD"]);
const ISSUES_URL = "https://github.com/remit-mail/reader-cloudflare/issues/new";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const emailOf = (body: unknown): string | null =>
  isRecord(body) && typeof body.email === "string" ? body.email : null;

const reportUrl = (detail: string): string => {
  const params = new URLSearchParams({
    title: "remit cannot load its API",
    body: `${detail}\n\nPage: ${window.location.href}`,
  });
  return `${ISSUES_URL}?${params.toString()}`;
};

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

const renewedRecently = (): boolean => {
  try {
    const last = Number(window.sessionStorage.getItem(RENEWAL_KEY) ?? "0");
    const elapsed = Date.now() - last;
    return elapsed >= 0 && elapsed < RENEWAL_GUARD_MS;
  } catch {
    return true;
  }
};

type ExpiryReport = { clientTime: string; partition: string };

const isExpiryReport = (value: unknown): value is ExpiryReport =>
  isRecord(value) && typeof value.clientTime === "string" && typeof value.partition === "string";

let directPartition: string | undefined;
const sessionPartition = (): string | undefined => {
  const runtime = getOfflineRuntime();
  return runtime ? runtime.snapshot().partition?.key : directPartition;
};

// The expiry report is telemetry: a failed write drops it and never holds the renewal.
const keepExpiryReport = (): void => {
  const partition = sessionPartition();
  if (!partition) return;
  const report: ExpiryReport = { clientTime: new Date().toISOString(), partition };
  try {
    window.sessionStorage.setItem(EXPIRY_REPORT_KEY, JSON.stringify(report));
  } catch {
    return;
  }
};

let pendingExpiryReport: ExpiryReport | undefined;

/**
 * Only the document a renewal returns to may send the report a lapsed session
 * kept (#257); every other document drops it.
 */
export const takeExpiryReport = (): void => {
  try {
    const stored = window.sessionStorage.getItem(EXPIRY_REPORT_KEY);
    window.sessionStorage.removeItem(EXPIRY_REPORT_KEY);
    if (stored === null) return;
    if (new URL(window.location.href).searchParams.get("reauth") !== "1") return;
    const report: unknown = JSON.parse(stored);
    if (isExpiryReport(report)) pendingExpiryReport = report;
  } catch {
    return;
  }
};

/**
 * The login Worker's own sign-out returns here with a marker, so it drops a
 * kept expiry report as a sign-out from this app does.
 */
export const recordLoginSignOut = (): void => {
  const url = new URL(window.location.href);
  if (url.searchParams.get(LOGIN_SIGNED_OUT_PARAM) !== "1") return;
  url.searchParams.delete(LOGIN_SIGNED_OUT_PARAM);
  window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
  try {
    window.localStorage.setItem(SIGNED_OUT_AT_KEY, String(Date.now()));
  } catch {
    return;
  }
};

const sendExpiryReport = (partition: string): void => {
  const report = pendingExpiryReport;
  pendingExpiryReport = undefined;
  if (!report || report.partition !== partition) return;
  if (signedOutAt() >= Date.parse(report.clientTime)) return;
  reportClientError("signedOut", 401, report.clientTime);
};

export const sendExpiryReportOnceVerified = (): void => {
  const runtime = getOfflineRuntime();
  if (!runtime || !pendingExpiryReport) return;
  const unsubscribe = runtime.subscribe(() => {
    const { verified, partition } = runtime.snapshot();
    if (!verified || !partition) return;
    unsubscribe();
    sendExpiryReport(partition.key);
  });
};

let leftToRenew = false;

export const renewOnce = (): boolean => {
  if (leftToRenew) return true;
  if (renewedRecently()) return false;
  try {
    window.sessionStorage.setItem(RENEWAL_KEY, String(Date.now()));
  } catch {
    return false;
  }
  keepExpiryReport();
  leftToRenew = true;
  window.location.replace(renewalUrl());
  return true;
};

const Frame = ({ children }: { children: ReactNode }) => (
  <AuthCard>
    <AuthHero />
    <div className="mt-6 flex flex-col gap-4 rounded-lg border border-line bg-surface p-7 shadow-lg">
      {children}
    </div>
  </AuthCard>
);

type Session = OfflineState["session"];

/**
 * A browser without offline mail has no offline runtime, so the gate verifies
 * the Access session itself, on the same request the runtime makes.
 */
let directSession: Session;
const directListeners = new Set<() => void>();
const setDirectSession = (next: Session): void => {
  directSession = next;
  for (const listener of directListeners) listener();
};
let releaseWrites: () => void = () => {};
const sessionVerdict = new Promise<void>((resolve) => {
  releaseWrites = resolve;
});

/**
 * Without the runtime, reads go out at once and writes wait for the first
 * session verdict. A refused write then reaches the client's shared renewal.
 */
export const holdWritesUntilVerdict = (): void => {
  client.interceptors.request.use(async (request) => {
    if (!READ_METHODS.has(request.method) && !getOfflineRuntime()) await sessionVerdict;
    return request;
  });
};

// A refusal renews through the client's shared renewal gate, which every refused request reaches.
const verifyDirectly = async (): Promise<boolean> => {
  if (!navigator.onLine) {
    setDirectSession({ status: "offline" });
    releaseWrites();
    return false;
  }
  try {
    const partition = await checkSession();
    if (partition === null) {
      setDirectSession({ status: "signedOut" });
      return false;
    }
    directPartition = partition;
    setDirectSession({ status: "ready" });
    sendExpiryReport(partition);
    return true;
  } catch (error) {
    setDirectSession({ status: "failed", error });
    return false;
  } finally {
    releaseWrites();
  }
};
const direct = {
  subscribe: (listener: () => void) => {
    directListeners.add(listener);
    if (directSession === undefined && directListeners.size === 1) void verifyDirectly();
    return () => directListeners.delete(listener);
  },
  session: () => directSession,
  verify: verifyDirectly,
};

const useAccessSession = () => {
  // Fixed for the page: changing the offline choice reloads it.
  const runtime = getOfflineRuntime();
  const source = runtime
    ? {
        subscribe: runtime.subscribe,
        session: () => runtime.snapshot().session,
        verify: runtime.verify,
      }
    : direct;
  return {
    session: useSyncExternalStore(source.subscribe, source.session),
    verify: source.verify,
  };
};

const AccessSessionGate = ({ children }: { children: ReactNode }) => {
  const { session, verify } = useAccessSession();

  // Render first: the session check never holds the first paint. Without the
  // runtime, a refusal shows the client's shared notice only if renewal refuses.
  const renewing = session?.status === "signedOut" && (leftToRenew || !getOfflineRuntime());
  if (!session || session.status === "ready" || renewing) return <>{children}</>;
  if (session.status === "signedOut") {
    return (
      <Frame>
        <Banner tone="warning">
          Your Cloudflare Access session has ended. Sign in again to return to this page.
        </Banner>
        <ButtonLink className="min-h-11" href={renewalUrl()}>
          Sign in again
        </ButtonLink>
      </Frame>
    );
  }
  const error = session.status === "failed" ? session.error : "This device is offline.";
  const detail = error instanceof Error ? error.message : String(error);
  return (
    <Frame>
      <Banner tone="danger">remit could not load its API. {detail}</Banner>
      <Button className="min-h-11" onClick={() => void verify()}>
        Retry
      </Button>
      <ButtonLink className="min-h-11" variant="ghost" href={reportUrl(detail)} external>
        Report an issue
      </ButtonLink>
    </Frame>
  );
};

// A same-origin form post: the Worker refuses a cross-site one before it wipes.
const signOut = async (): Promise<void> => {
  const form = document.createElement("form");
  form.method = "post";
  form.action = SIGN_OUT_URL;
  document.body.append(form);
  form.submit();
};

const AccessAccount = ({ children }: AuthAccountProps) => {
  const [email, setEmail] = useState<string | null>(null);

  useEffect(() => {
    fetch(IDENTITY_URL, { credentials: "same-origin" })
      .then((response) => (response.ok ? response.json() : null))
      .then(
        (body: unknown) => setEmail(emailOf(body)),
        () => setEmail(null),
      );
  }, []);

  return <>{children({ email, signOut })}</>;
};

export const accessAuthProvider: AuthProvider = {
  reauthenticate: () => window.location.assign(renewalUrl()),
  configure: () => {},
  getToken: async () => null,
  resetToken: () => {},
  SessionGate: AccessSessionGate,
  Account: AccessAccount,
};
