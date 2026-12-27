import { and, eq, ne, notExists, or, sql } from "drizzle-orm";
import type { Tenant, VerifiedIdentity } from "./access";
import { openAppDb } from "./db/client";
import { personCredentialDeletes } from "./db/person-credentials";
import { tenantEmails, tenantKeys } from "./db/schema";
import type { LoginOperatorService } from "./operator-audit-contract";

export const normalizedEmail = (email: string): string => email.trim().toLowerCase();

export const recordTenantEmail = async (
  binding: D1Database,
  tenantId: string,
  email: string,
): Promise<void> => {
  const normalized = normalizedEmail(email);
  if ((await emailOfTenant(binding, tenantId)) === normalized) return;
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

/**
 * Records a verified person in the tenant directory. A service token, or a
 * person whose assertion names no email, is not recorded: their `email` falls
 * back to the tenant id, which must never reach the directory.
 */
export const recordIdentity = async (
  binding: D1Database,
  { claimedEmail, service, tenantId }: VerifiedIdentity,
): Promise<void> => {
  if (service || claimedEmail === undefined) return;
  await recordTenantEmail(binding, tenantId, claimedEmail);
};

/** Records a verified person first, then returns their tenant. */
export const enrolTenant = async (
  binding: D1Database,
  identity: VerifiedIdentity,
): Promise<Tenant> => {
  await recordIdentity(binding, identity);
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

export const mailTenantOfEmail = async (
  binding: D1Database,
  email: string,
): Promise<string | undefined> => {
  const [row] = await openAppDb(binding)
    .selectDistinct({ tenantId: tenantEmails.tenantId })
    .from(tenantEmails)
    .innerJoin(tenantKeys, eq(tenantKeys.tenantId, tenantEmails.tenantId))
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

export const mailTenantEmails = async (binding: D1Database): Promise<readonly string[]> => {
  const rows = await openAppDb(binding)
    .selectDistinct({ email: tenantEmails.email })
    .from(tenantEmails)
    .innerJoin(tenantKeys, eq(tenantKeys.tenantId, tenantEmails.tenantId));
  return rows.map((row) => row.email);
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
