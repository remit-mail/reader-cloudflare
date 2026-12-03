import type { UserIdentity } from "@remit/backend/serve";
import { deriveAccountConfigId } from "@remit/data-ports/id";
import type { Env } from "./env";
import { recordTenantEmail } from "./tenant-email";

export interface Tenant {
  readonly tenantId: string;
  readonly accountConfigId: string;
  readonly email: string;
  readonly service: boolean;
}

export type TenantResult =
  | { readonly ok: true; readonly tenant: Tenant }
  | { readonly ok: false; readonly reason: string };

interface RsaJwk {
  readonly kid: string;
  readonly kty: "RSA";
  readonly n: string;
  readonly e: string;
}

interface JwtHeader {
  readonly alg: string;
  readonly kid: string;
}

interface AccessClaims {
  readonly sub: string;
  readonly email?: string;
  readonly common_name?: string;
  readonly iss: string;
  readonly aud: string | readonly string[];
  readonly exp: number;
  readonly nbf?: number;
}

interface KeySet {
  readonly keys: ReadonlyMap<string, CryptoKey>;
  readonly fetchedAt: number;
}

const JWKS_TTL_MS = 5 * 60 * 1000;
const UNKNOWN_KID_TTL_MS = 30 * 1000;
const CLOCK_SKEW_S = 60;
const HEADER = "cf-access-jwt-assertion";
const COOKIE = "CF_Authorization";

const keySets = new Map<string, KeySet>();
const refetches = new Map<string, Promise<KeySet>>();
const encoder = new TextEncoder();
const decoder = new TextDecoder();

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const isRsaJwk = (value: unknown): value is RsaJwk =>
  isRecord(value) &&
  value.kty === "RSA" &&
  typeof value.kid === "string" &&
  typeof value.n === "string" &&
  typeof value.e === "string";

const isJwtHeader = (value: unknown): value is JwtHeader =>
  isRecord(value) && typeof value.alg === "string" && typeof value.kid === "string";

const isAudience = (value: unknown): value is string | readonly string[] =>
  typeof value === "string" ||
  (Array.isArray(value) && value.every((entry) => typeof entry === "string"));

const isAccessClaims = (value: unknown): value is AccessClaims =>
  isRecord(value) &&
  typeof value.sub === "string" &&
  (value.email === undefined || typeof value.email === "string") &&
  (value.common_name === undefined || typeof value.common_name === "string") &&
  typeof value.iss === "string" &&
  isAudience(value.aud) &&
  typeof value.exp === "number" &&
  (value.nbf === undefined || typeof value.nbf === "number");

const base64UrlDecode = (text: string): Uint8Array<ArrayBuffer> | undefined => {
  if (!/^[A-Za-z0-9_-]*$/.test(text) || text.length % 4 === 1) return undefined;
  const padded = text
    .replace(/-/g, "+")
    .replace(/_/g, "/")
    .padEnd(Math.ceil(text.length / 4) * 4, "=");
  return Uint8Array.from(atob(padded), (char) => char.charCodeAt(0));
};

const parseJson = (bytes: Uint8Array | undefined): unknown => {
  if (bytes === undefined) return undefined;
  const text = decoder.decode(bytes);
  if (!text.startsWith("{")) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

const bearerToken = (request: Request): string | undefined => {
  const match = /^Bearer\s+(\S+)$/i.exec(request.headers.get("authorization") ?? "");
  return match?.[1];
};

const readToken = (request: Request): string | undefined => {
  const header = request.headers.get(HEADER);
  if (header) return header;
  const bearer = bearerToken(request);
  if (bearer !== undefined) return bearer;
  const cookies = request.headers.get("cookie") ?? "";
  for (const part of cookies.split(";")) {
    const at = part.indexOf("=");
    if (at !== -1 && part.slice(0, at).trim() === COOKIE) return part.slice(at + 1).trim();
  }
  return undefined;
};

const fetchKeySet = async (teamDomain: string): Promise<KeySet> => {
  const response = await fetch(`https://${teamDomain}/cdn-cgi/access/certs`);
  if (!response.ok) throw new Error(`Access JWKS fetch failed with ${response.status}`);
  const body: unknown = await response.json();
  if (!isRecord(body) || !Array.isArray(body.keys)) throw new Error("Access JWKS has no keys");
  const keys = new Map<string, CryptoKey>();
  for (const jwk of body.keys.filter(isRsaJwk)) {
    const key = await crypto.subtle.importKey(
      "jwk",
      { kty: jwk.kty, n: jwk.n, e: jwk.e },
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"],
    );
    keys.set(jwk.kid, key);
  }
  const keySet = { keys, fetchedAt: Date.now() };
  keySets.set(teamDomain, keySet);
  return keySet;
};

const refetchKeySet = (teamDomain: string): Promise<KeySet> => {
  const inFlight = refetches.get(teamDomain);
  if (inFlight !== undefined) return inFlight;
  const refetch = fetchKeySet(teamDomain).finally(() => refetches.delete(teamDomain));
  refetches.set(teamDomain, refetch);
  return refetch;
};

const findKey = async (teamDomain: string, kid: string): Promise<CryptoKey | undefined> => {
  const cached = keySets.get(teamDomain);
  if (cached !== undefined) {
    const key = cached.keys.get(kid);
    const ttl = key === undefined ? UNKNOWN_KID_TTL_MS : JWKS_TTL_MS;
    if (cached.fetchedAt + ttl > Date.now()) return key;
  }
  return (await refetchKeySet(teamDomain)).keys.get(kid);
};

const denied = (reason: string): { readonly ok: false; readonly reason: string } => ({
  ok: false,
  reason,
});

const subjectOf = (claims: AccessClaims): string => claims.sub || (claims.common_name ?? "");

const admitted = (tenantId: string, email: string, service: boolean): TenantResult => ({
  ok: true,
  tenant: { tenantId, accountConfigId: deriveAccountConfigId(tenantId), email, service },
});

export const isOperator = (tenant: Tenant, env: Pick<Env, "OPERATOR_EMAILS">): boolean =>
  !tenant.service &&
  env.OPERATOR_EMAILS.split(",")
    .map((email) => email.trim().toLowerCase())
    .includes(tenant.email.toLowerCase());

export const hasOperatorGrant = (scopes: readonly string[], operator: boolean): boolean =>
  scopes.includes("operator") && operator;

export const identityOf = (tenant: Tenant): UserIdentity => ({
  kind: "user",
  accountConfigId: tenant.accountConfigId,
  sub: tenant.tenantId,
  email: tenant.email,
});

const DEV_IDENTITY_HEADER = "x-dev-identity";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

const toHex = (bytes: ArrayBuffer): string =>
  Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");

const admittedPerson = async (
  env: Env,
  tenantId: string,
  email: string,
  recordEmail: boolean,
): Promise<TenantResult> => {
  if (recordEmail) await recordTenantEmail(env.DB, tenantId, email);
  return admitted(tenantId, email, false);
};

const devTenant = async (
  request: Request,
  env: Env,
  email: string,
  recordEmail: boolean,
): Promise<TenantResult> => {
  if (!LOOPBACK_HOSTS.has(new URL(request.url).hostname)) {
    return denied("dev identity is only accepted on loopback");
  }
  if (!email.includes("@")) return denied("malformed dev identity");
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(email.toLowerCase()));
  return admittedPerson(env, `dev-${toHex(digest).slice(0, 32)}`, email, recordEmail);
};

type ClaimsResult =
  | { readonly ok: true; readonly claims: AccessClaims }
  | { readonly ok: false; readonly reason: string };

const verifiedClaims = async (request: Request, env: Env): Promise<ClaimsResult> => {
  const token = readToken(request);
  if (token === undefined) return denied("missing Access token");
  const parts = token.split(".");
  const [encodedHeader, encodedClaims, encodedSignature] = parts;
  if (
    parts.length !== 3 ||
    encodedHeader === undefined ||
    encodedClaims === undefined ||
    encodedSignature === undefined
  ) {
    return denied("malformed Access token");
  }
  const header = parseJson(base64UrlDecode(encodedHeader));
  if (!isJwtHeader(header) || header.alg !== "RS256") return denied("unsupported Access token");
  const signature = base64UrlDecode(encodedSignature);
  if (signature === undefined) return denied("malformed Access token");
  const key = await findKey(env.ACCESS_TEAM_DOMAIN, header.kid);
  if (key === undefined) return denied("unknown Access signing key");
  const valid = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    key,
    signature,
    encoder.encode(`${encodedHeader}.${encodedClaims}`),
  );
  if (!valid) return denied("invalid Access token signature");
  const claims = parseJson(base64UrlDecode(encodedClaims));
  if (!isAccessClaims(claims)) return denied("malformed Access token claims");
  if (claims.iss !== `https://${env.ACCESS_TEAM_DOMAIN}`) return denied("wrong Access issuer");
  const audiences = typeof claims.aud === "string" ? [claims.aud] : claims.aud;
  if (!audiences.includes(env.ACCESS_AUD)) return denied("wrong Access audience");
  const now = Date.now() / 1000;
  if (claims.exp + CLOCK_SKEW_S < now) return denied("expired Access token");
  if (claims.nbf !== undefined && claims.nbf - CLOCK_SKEW_S > now) {
    return denied("Access token not yet valid");
  }
  return { ok: true, claims };
};

export const requireTenant = async (
  request: Request,
  env: Env,
  { recordEmail = true } = {},
): Promise<TenantResult> => {
  if (env.ACCESS_DEV_IDENTITY !== undefined) {
    return devTenant(
      request,
      env,
      request.headers.get(DEV_IDENTITY_HEADER) ?? env.ACCESS_DEV_IDENTITY,
      recordEmail,
    );
  }
  const verified = await verifiedClaims(request, env);
  if (!verified.ok) return verified;
  const subject = subjectOf(verified.claims);
  if (subject === "") return denied("Access token names no subject");
  const { email } = verified.claims;
  if (verified.claims.sub === "" || email === undefined || email === "") {
    return admitted(subject, email || subject, verified.claims.sub === "");
  }
  return admittedPerson(env, subject, email, recordEmail);
};

export const requireServiceTenant = async (request: Request, env: Env): Promise<TenantResult> => {
  const verified = await verifiedClaims(request, env);
  if (!verified.ok) return verified;
  const { sub, common_name: commonName } = verified.claims;
  if (sub !== "" || commonName === undefined || commonName === "") {
    return denied("Access token is not a service token");
  }
  return admitted(commonName, commonName, true);
};
