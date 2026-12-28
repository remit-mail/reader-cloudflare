import { and, eq, ne, notExists, or, sql } from "drizzle-orm";
import type { Tenant, VerifiedIdentity } from "./access";
import { openAppDb } from "./db/client";
import { personCredentialDeletes } from "./db/person-credentials";
import { tenantEmails, tenantKeys } from "./db/schema";
import type { Env } from "./env";
import type { LoginOperatorService } from "./login-operator-contract";

export const normalizedEmail = (email: string): string => email.trim().toLowerCase();

export const recordTenantEmail = async (
  binding: D1Database,
  tenantId: string,
  email: string,
): Promise<void> => {
  const normalized = normalizedEmail(email);
  const db = openAppDb(binding);
  const unenrolled = notExists(
    db.select({ one: sql`1` }).from(tenantEmails).where(eq(tenantEmails.tenantId, tenantId)),
  );
  await db.batch([
    ...personCredentialDeletes(db, tenantId, { disabled: true }, unenrolled),
    db
      .delete(tenantEmails)
      .where(and(eq(tenantEmails.email, normalized), ne(tenantEmails.tenantId, tenantId))),
    db
      .insert(tenantEmails)
      .values({ tenantId, email: normalized })
      .onConflictDoUpdate({
        target: tenantEmails.tenantId,
        set: { email: normalized },
        setWhere: sql`${tenantEmails.email} <> excluded.email`,
      }),
  ]);
};

export const tenantOf = ({ claimedEmail, ...identity }: VerifiedIdentity): Tenant => ({
  ...identity,
  email: claimedEmail ?? identity.tenantId,
});

/** Access let somebody in who can't sign in any more. */
export class NoSignInError extends Error {
  constructor() {
    super("this sign-in is gone");
    this.name = "NoSignInError";
  }
}

type DirectoryEnv = Pick<Env, "ACCESS_DEV_IDENTITY" | "DB" | "LOGIN_OPERATOR">;

/**
 * Records a verified person in the tenant directory. A service token, or a
 * person whose assertion names no email, is not recorded: their `email` falls
 * back to the tenant id, which must never reach the directory. A session at
 * Access outlives the sign-in, so somebody new is asked for at the login Worker
 * once. Only a local Worker has an `ACCESS_DEV_IDENTITY`, and no sign-ins.
 */
export const recordIdentity = async (
  { ACCESS_DEV_IDENTITY, DB, LOGIN_OPERATOR }: DirectoryEnv,
  { claimedEmail, service, tenantId }: VerifiedIdentity,
): Promise<void> => {
  if (service || claimedEmail === undefined) return;
  if ((await emailOfTenant(DB, tenantId)) === normalizedEmail(claimedEmail)) return;
  if (ACCESS_DEV_IDENTITY === undefined && (await LOGIN_OPERATOR.isDisabled(claimedEmail))) {
    throw new NoSignInError();
  }
  await recordTenantEmail(DB, tenantId, claimedEmail);
};

/** Records a verified person first, then returns their tenant. */
export const enrolTenant = async (
  env: DirectoryEnv,
  identity: VerifiedIdentity,
): Promise<Tenant> => {
  await recordIdentity(env, identity);
  return tenantOf(identity);
};

export const emailOfTenant = async (
  binding: D1Database,
  tenantId: string,
): Promise<string | undefined> => {
  const [row] = await openAppDb(binding)
    .select({ email: tenantEmails.email })
    .from(tenantEmails)
    .where(eq(tenantEmails.tenantId, tenantId));
  return row?.email;
};

export const tenantOfEmail = async (
  binding: D1Database,
  email: string,
): Promise<string | undefined> => {
  const [row] = await openAppDb(binding)
    .select({ tenantId: tenantEmails.tenantId })
    .from(tenantEmails)
    .where(eq(tenantEmails.email, normalizedEmail(email)));
  return row?.tenantId;
};

/** `person` is an email address or a tenant id, because the agent token on dev has no address. */
export const mailTenantOfPerson = async (
  binding: D1Database,
  person: string,
): Promise<string | undefined> => {
  const [row] = await openAppDb(binding)
    .selectDistinct({ tenantId: tenantKeys.tenantId })
    .from(tenantKeys)
    .leftJoin(tenantEmails, eq(tenantEmails.tenantId, tenantKeys.tenantId))
    .where(or(eq(tenantKeys.tenantId, person), eq(tenantEmails.email, normalizedEmail(person))));
  return row?.tenantId;
};

export const isTenantDisabled = async (
  binding: D1Database,
  login: Pick<LoginOperatorService, "isDisabled">,
  tenantId: string,
): Promise<boolean> => {
  const email = await emailOfTenant(binding, tenantId);
  return email === undefined || (await login.isDisabled(email));
};

export const isTenantOperator = async (
  binding: D1Database,
  login: Pick<LoginOperatorService, "isOperator">,
  tenantId: string,
): Promise<boolean> => {
  const email = await emailOfTenant(binding, tenantId);
  return email !== undefined && (await login.isOperator(email));
};
