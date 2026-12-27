import type { PersonEmail } from "../../../src/operator-audit-contract";
import { type AuditKind, auditStatement } from "./audit";
import { mailerOf } from "./capture";
import { configOf, isOperator, normalizeEmail } from "./config";
import type { Env } from "./env";
import { sendInvite } from "./mail";
import { issueInvite, revokeInvite as revokeInviteById } from "./routes/app";

const COMMAND = "command";

export type PersonAnswer = { readonly ok: true } | { readonly ok: false; readonly message: string };

interface Person {
  readonly id: string;
  readonly email: string;
}

const personOf = (db: D1Database, email: string): Promise<Person | null> =>
  db
    .prepare("SELECT id, email FROM user WHERE email = ?")
    .bind(normalizeEmail(email))
    .first<Person>();

const refused = (message: string): PersonAnswer => ({ ok: false, message });

const noAccount = (email: string): PersonAnswer => refused(`${email} has no account.`);

const audited = (
  db: D1Database,
  email: string,
  event: AuditKind,
  onlyAfterChange = false,
): D1PreparedStatement =>
  auditStatement(
    db,
    { actor: COMMAND, email, address: "", event, outcome: "Succeeded" },
    Date.now(),
    onlyAfterChange,
  );

const signedOut = (db: D1Database, { id }: Person): D1PreparedStatement[] => [
  db.prepare("DELETE FROM session WHERE user_id = ?").bind(id),
  db.prepare("DELETE FROM oauth_access_token WHERE user_id = ?").bind(id),
];

export const invitePerson = async (env: Env, address: string): Promise<PersonAnswer> => {
  const email = normalizeEmail(address);
  if ((await personOf(env.DB, email)) !== null) return refused(`${email} has an account.`);
  const { inviteId, token } = await issueInvite(env.DB, email, COMMAND);
  const sent = await sendInvite(mailerOf(env), configOf(env), email, token);
  if (!sent.ok) {
    await revokeInviteById(env.DB, inviteId);
    return refused(`The invitation was not sent: ${sent.reason}`);
  }
  await audited(env.DB, email, "InviteIssued").run();
  return { ok: true };
};

export const revokeInvite = async (env: Env, address: string): Promise<PersonAnswer> => {
  const email = normalizeEmail(address);
  const [revoked] = await env.DB.batch([
    env.DB.prepare(
      "UPDATE invite SET state = 'Revoked', state_changed_at = ? WHERE email = ? AND state = 'Open'",
    ).bind(Date.now(), email),
    audited(env.DB, email, "InviteRevoked", true),
  ]);
  return revoked?.meta.changes ? { ok: true } : refused(`${email} has no open invitation.`);
};

export const disablePerson = async (env: Env, email: string): Promise<PersonAnswer> => {
  const person = await personOf(env.DB, email);
  if (person === null) return noAccount(email);
  await env.OPERATOR_SETTINGS.revokePersonCredentials(person.email, true);
  await env.DB.batch([
    env.DB.prepare("UPDATE user SET banned = 1, updated_at = ? WHERE id = ?").bind(
      Date.now(),
      person.id,
    ),
    ...signedOut(env.DB, person),
    audited(env.DB, person.email, "Disabled"),
  ]);
  return { ok: true };
};

export const enablePerson = async (env: Env, email: string): Promise<PersonAnswer> => {
  const person = await personOf(env.DB, email);
  if (person === null) return noAccount(email);
  await env.DB.batch([
    env.DB.prepare("UPDATE user SET banned = 0, updated_at = ? WHERE id = ?").bind(
      Date.now(),
      person.id,
    ),
    audited(env.DB, person.email, "Enabled"),
  ]);
  return { ok: true };
};

export const resetFactors = async (env: Env, email: string): Promise<PersonAnswer> => {
  const person = await personOf(env.DB, email);
  if (person === null) return noAccount(email);
  await env.OPERATOR_SETTINGS.revokePersonCredentials(person.email, false);
  await env.DB.batch([
    env.DB.prepare("DELETE FROM two_factor WHERE user_id = ?").bind(person.id),
    env.DB.prepare("DELETE FROM passkey WHERE user_id = ?").bind(person.id),
    env.DB.prepare("UPDATE user SET two_factor_enabled = 0, updated_at = ? WHERE id = ?").bind(
      Date.now(),
      person.id,
    ),
    ...signedOut(env.DB, person),
    audited(env.DB, person.email, "FactorReset"),
  ]);
  return { ok: true };
};

/** The app asks this for an operator. It hides the other operators. */
export const personEmail = async (
  env: Env,
  callerEmail: string,
  userId: string,
): Promise<PersonEmail> => {
  const caller = await env.DB.prepare(
    "SELECT id FROM user WHERE email = ? AND COALESCE(banned, 0) = 0",
  )
    .bind(normalizeEmail(callerEmail))
    .first<{ id: string }>();
  const person = await env.DB.prepare("SELECT id, email FROM user WHERE id = ?")
    .bind(userId)
    .first<Person>();
  if (
    caller === null ||
    person === null ||
    (person.id !== caller.id && isOperator(configOf(env), person.email))
  ) {
    return { ok: false, refusal: "not_found" };
  }
  return { ok: true, email: person.email };
};
