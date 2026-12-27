import { z } from "zod";
import type {
  MailPoints,
  MailRestore,
  OperatorSettingsService,
  RemovedMailboxCount,
  UnlistedFolder,
  UnlistedMailCount,
} from "../../../../src/operator-settings-contract";
import {
  type AdminUser,
  adminPage,
  auditPage,
  enrollPage,
  type Loaded,
  tenantClassificationForm,
  toResponse,
  type UserState,
} from "../admin-page";
import { type AuditEntry, audit, auditRows, auditStatement } from "../audit";
import type { Auth } from "../auth";
import { addressOf, clearKey, userKey } from "../backoff";
import { isOperator, type LoginConfig, normalizeEmail } from "../config";
import { json, notFound } from "../http";
import type { LoginPeople, LoginPeopleRefusal } from "../people-admin";
import { reserveOrAudit } from "../second-factor";
import {
  type AdminAction,
  type Binding,
  consumeChallenge,
  isAdminAction,
  loadOperatorFactors,
  type Operator,
  openChallenge,
  type Proof,
  SELF_ACTIONS,
  stepUpMethodOf,
  verifyProof,
} from "../step-up";

export interface AdminContext {
  readonly auth: Auth;
  readonly config: LoginConfig;
  readonly db: D1Database;
  readonly people: LoginPeople;
  readonly settings: OperatorSettingsService;
}

interface OperatorSession {
  readonly operator: Operator;
  readonly sessionId: string;
}

export const operatorSession = async (
  context: AdminContext,
  request: Request,
): Promise<OperatorSession | null> => {
  const found = await context.auth.api.getSession({ headers: request.headers });
  if (!found) return null;
  const { user, session } = found;
  if ((user as { banned?: boolean | null }).banned) return null;
  if (!isOperator(context.config, user.email)) return null;
  return {
    operator: await loadOperatorFactors(context.db, user.id, normalizeEmail(user.email)),
    sessionId: session.id,
  };
};

interface UserListRow {
  id: string;
  email: string;
  banned: number | null;
  two_factor_enabled: number | null;
  passkeys: number;
  sessions: number;
  last_sign_in: number | null;
}

const listUsers = async (db: D1Database, now: number): Promise<AdminUser[]> => {
  const users = await db
    .prepare(
      `SELECT user.id AS id, user.email AS email, user.banned AS banned, user.two_factor_enabled AS two_factor_enabled,
        (SELECT COUNT(*) FROM passkey WHERE passkey.user_id = user.id) AS passkeys,
        (SELECT COUNT(*) FROM session WHERE session.user_id = user.id AND session.expires_at > ?1) AS sessions,
        (SELECT MAX(at) FROM audit_event WHERE audit_event.email = user.email AND event = 'SignIn' AND outcome = 'Succeeded') AS last_sign_in
      FROM user ORDER BY user.email`,
    )
    .bind(now)
    .all<UserListRow>();
  const invited = await db
    .prepare(
      "SELECT email, MAX(expires_at) AS expires_at FROM invite WHERE state = 'Open' AND email NOT IN (SELECT email FROM user) GROUP BY email ORDER BY email",
    )
    .all<{ email: string; expires_at: number }>();
  const stateOf = (row: UserListRow): UserState => (row.banned ? "disabled" : "active");
  return [
    ...users.results.map((row) => ({
      userId: row.id,
      email: row.email,
      state: stateOf(row),
      passkeys: row.passkeys,
      app: Boolean(row.two_factor_enabled),
      sessions: row.sessions,
      lastSignIn: row.last_sign_in,
    })),
    ...invited.results.map((row) => ({
      userId: null,
      email: row.email,
      state: row.expires_at > now ? ("invited" as const) : ("expired" as const),
      passkeys: 0,
      app: false,
      sessions: 0,
      lastSignIn: null,
    })),
  ];
};

const loaded = <View>(read: Promise<View>): Promise<Loaded<View>> =>
  read.then(
    (view) => ({ ok: true, view }),
    (error: unknown) => ({
      ok: false,
      message: error instanceof Error ? error.message : String(error),
    }),
  );

export const renderAdmin = async (context: AdminContext, request: Request): Promise<Response> => {
  const session = await operatorSession(context, request);
  if (session === null) return notFound();
  if (stepUpMethodOf(session.operator) === null) return toResponse(enrollPage());
  const [users, classification, googleClient, tenantEmailList] = await Promise.all([
    listUsers(context.db, Date.now()),
    loaded(context.settings.readClassification()),
    loaded(context.settings.readGoogleClient()),
    context.settings.listTenantEmails(),
  ]);
  const tenantEmails = new Set(tenantEmailList.map(normalizeEmail));
  const restorable = users.flatMap(({ userId, email }) =>
    userId !== null &&
    tenantEmails.has(normalizeEmail(email)) &&
    mayRestore(context.config, session.operator, normalizeEmail(email))
      ? [email]
      : [],
  );
  const tenants = users.flatMap(({ userId, email }) =>
    userId === null || !tenantEmails.has(normalizeEmail(email)) || isOperator(context.config, email)
      ? []
      : [{ userId, email }],
  );
  return toResponse(
    adminPage(
      session.operator.email,
      users,
      classification,
      googleClient,
      tenants,
      restorable,
      (email) => isOperator(context.config, email),
    ),
  );
};

export const renderTenantClassification = async (
  context: AdminContext,
  request: Request,
): Promise<Response> => {
  const session = await operatorSession(context, request);
  if (session === null) return notFound();
  if (stepUpMethodOf(session.operator) === null) return notFound();
  const userId = new URL(request.url).searchParams.get("userId");
  if (userId === null || userId.length > 320) return notFound();
  const user = await context.db
    .prepare("SELECT email FROM user WHERE id = ?")
    .bind(userId)
    .first<{ email: string }>();
  if (user === null || isOperator(context.config, user.email)) return notFound();
  if (!(await context.settings.hasTenant(user.email))) return notFound();
  const tenant = await context.settings.readTenantClassification(user.email);
  return toResponse(tenantClassificationForm({ ok: true, userId, ...tenant }));
};

export const renderAudit = async (context: AdminContext, request: Request): Promise<Response> => {
  const session = await operatorSession(context, request);
  if (session === null) return notFound();
  if (stepUpMethodOf(session.operator) === null) return toResponse(enrollPage());
  const requested = Number(new URL(request.url).searchParams.get("days") ?? "7");
  const days = Number.isInteger(requested) ? Math.min(90, Math.max(1, requested)) : 7;
  return toResponse(auditPage(days, await auditRows(context.db, days)));
};

const challengeBody = z.object({
  action: z.string(),
  targetEmail: z.string().max(320),
});

const actionBody = z.object({
  adminChallengeId: z.string().max(64),
  action: z.string(),
  targetEmail: z.string().max(320),
  assertion: z.unknown().optional(),
  totpCode: z.string().max(12).optional(),
  classification: z
    .object({
      presetId: z.enum(["Jev", "Jina", "Mistral", "Gemini", "OpenAiCompatible", "Local"]),
      model: z.string().max(200),
      baseUrl: z.string().max(2048),
      apiKey: z.string().max(4096),
      dailyLimit: z.number(),
      enabled: z.boolean(),
    })
    .optional(),
  googleClient: z
    .object({
      clientId: z.string().max(4096),
      clientSecret: z.string().max(4096),
      services: z.union([
        z.tuple([z.literal("Calendar")]),
        z.tuple([z.literal("Calendar"), z.literal("Mail")]),
      ]),
    })
    .optional(),
  time: z.string().max(100).optional(),
  bookmark: z.string().max(100).optional(),
});

type ActionInput = Pick<
  z.infer<typeof actionBody>,
  "classification" | "googleClient" | "time" | "bookmark"
>;

type TargetCheck = { readonly ok: true } | { readonly ok: false; readonly message: string };

const mayRestore = (config: LoginConfig, operator: Operator, email: string): boolean =>
  email === operator.email || !isOperator(config, email);

const ON_MAIL: ReadonlySet<AdminAction> = new Set(["FindMailPoints", "RestoreMail"]);

const checkTarget = (
  config: LoginConfig,
  operator: Operator,
  action: AdminAction,
  targetEmail: string,
): TargetCheck => {
  if (SELF_ACTIONS.has(action)) {
    return targetEmail === operator.email
      ? { ok: true }
      : { ok: false, message: "This action names your own email as its target." };
  }
  if (!z.email().safeParse(targetEmail).success) {
    return { ok: false, message: "Enter a valid email address." };
  }
  if (ON_MAIL.has(action) && mayRestore(config, operator, targetEmail)) return { ok: true };
  if (action !== "Invite" && isOperator(config, targetEmail)) {
    return {
      ok: false,
      message:
        "Operators cannot act on an operator account. Change operator_emails in the deploy config instead.",
    };
  }
  return { ok: true };
};

const AUDIT_EVENT: Readonly<Record<AdminAction, AuditEntry["event"]>> = {
  Invite: "InviteIssued",
  Disable: "Disabled",
  Enable: "Enabled",
  ResetFactors: "FactorReset",
  SignOutEverywhere: "SignOutEverywhere",
  RotateKeys: "KeysRotated",
  RevokeKeys: "KeysRevoked",
  RevokeInvite: "InviteRevoked",
  SetClassification: "ClassificationSet",
  ClearClassification: "ClassificationCleared",
  SetTenantClassification: "ClassificationSet",
  ClearTenantClassification: "ClassificationCleared",
  FindMailPoints: "MailPointsFound",
  RestoreMail: "MailRestored",
  CountRemovedMailboxes: "RemovedMailboxesCounted",
  CountUnlistedMails: "UnlistedMailsCounted",
  SetGoogleClient: "GoogleClientSet",
  ClearGoogleClient: "GoogleClientCleared",
};

const refuse = async (
  context: AdminContext,
  operator: Operator,
  action: AdminAction,
  targetEmail: string,
  address: string,
  message: string,
): Promise<Response> => {
  await auditStatement(
    context.db,
    {
      actor: operator.email,
      email: targetEmail,
      address,
      event: AUDIT_EVENT[action],
      outcome: "Refused",
    },
    Date.now(),
  ).run();
  return json(403, { message });
};

export const openAdminChallenge = async (
  context: AdminContext,
  request: Request,
  body: unknown,
): Promise<Response> => {
  const session = await operatorSession(context, request);
  if (session === null) return notFound();
  const { operator } = session;
  if (stepUpMethodOf(operator) === null) {
    return json(403, {
      message: "Add a passkey or an authenticator app on the Security page first.",
    });
  }
  const parsed = challengeBody.safeParse(body);
  if (!parsed.success || !isAdminAction(parsed.data.action)) {
    return json(400, { message: "Unknown admin action." });
  }
  const action = parsed.data.action;
  const targetEmail = normalizeEmail(parsed.data.targetEmail);
  const address = addressOf(request);
  const target = checkTarget(context.config, operator, action, targetEmail);
  if (!target.ok) return refuse(context, operator, action, targetEmail, address, target.message);
  const opened = await openChallenge(
    context.db,
    context.config,
    operator,
    { operatorUserId: operator.userId, sessionId: session.sessionId, action, targetEmail },
    Date.now(),
  );
  if (opened === null) {
    return json(403, {
      message: "Add a passkey or an authenticator app on the Security page first.",
    });
  }
  return json(200, opened);
};

interface LabelledPoint {
  readonly label: string;
  readonly bookmark: string;
}

type Outcome =
  | {
      readonly ok: true;
      readonly message?: string;
      readonly points?: readonly LabelledPoint[];
    }
  | { readonly ok: false; readonly status: number; readonly message: string };

const userIdOf = (db: D1Database, email: string) =>
  db
    .prepare("SELECT id, banned FROM user WHERE email = ?")
    .bind(email)
    .first<{ id: string; banned: number | null }>();

const toTheSecond = (at: number): string =>
  `${new Date(at).toISOString().slice(0, 19).replace("T", " ")} UTC`;

const labelled = ({ now, before, after }: MailPoints): LabelledPoint[] => [
  ...(before === undefined
    ? []
    : [{ label: `Last point before: ${toTheSecond(before.at)}`, bookmark: before.bookmark }]),
  ...(after === undefined
    ? []
    : [{ label: `First point after: ${toTheSecond(after.at)}`, bookmark: after.bookmark }]),
  { label: "The mail as it is now", bookmark: now },
];

const pointsMessage = ({ before, after }: MailPoints): string =>
  [
    "Each point holds everything that was stored until its time. Choose one to fill in its bookmark below.",
    ...(before === undefined ? ["Cloudflare has no point before that time."] : []),
    ...(after === undefined ? ["Cloudflare has no point after that time yet."] : []),
  ].join("\n");

const restoredMessage = (
  email: string,
  {
    undoBookmark,
    stoppedMails,
    newestChange,
    migrationsRunAgain,
  }: Extract<MailRestore, { ok: true }>,
): string =>
  [
    `The mail of ${email} was put back.`,
    `To undo it, put the mail back to this bookmark, within 30 days: ${undoBookmark}`,
    "Write the bookmark down now. This page shows it once.",
    ...(newestChange === null
      ? []
      : [`The newest change in this mail is from ${toTheSecond(newestChange)}.`]),
    `Mails that were waiting and now say "May have been sent": ${stoppedMails}.`,
    ...(migrationsRunAgain.length > 0
      ? [`Migrations that ran again: ${migrationsRunAgain.join(", ")}.`]
      : []),
  ].join("\n");

export const countMessage = ({
  expected,
  counted,
  missing,
  steps,
  unfinished,
  mailsWithoutFolder,
}: RemovedMailboxCount): string => {
  const clear =
    missing === 0 && steps.every(({ existing, unknown }) => existing === 0 && unknown === 0);
  return [
    clear
      ? "Nothing in this count belongs to a mailbox that still exists."
      : "Stop here and write this count down. Not every number that must be 0 is 0.",
    `People: ${expected}, counted: ${counted}, missing: ${missing}.`,
    ...steps.map(
      ({ step, touched, existing, unknown }) =>
        `${step}: ${touched} (of an existing mailbox: ${existing}, can't tell: ${unknown})`,
    ),
    `Removed mailboxes whose folders are still stored: ${unfinished}.`,
    `Not part of this clean-up: ${mailsWithoutFolder} stored mails have no folder any more.`,
  ].join("\n");
};

const folderLine = ({ mailbox, role, onServer, listed, syncing }: UnlistedFolder) =>
  `Mailbox ${mailbox}, ${role}: the mail server shows ${onServer}, Remit lists ${listed}, ${
    listed > onServer ? `${listed - onServer} more` : `${onServer - listed} fewer`
  }.${syncing ? " This folder is still syncing, so it is not in a total." : ""}`;

export const unlistedMessage = ({
  mailboxes,
  unreachable,
  folders,
  allMail,
  labelFolders,
}: UnlistedMailCount): string => {
  const unlisted = folders
    .filter(({ syncing, onServer, listed }) => !syncing && onServer > listed)
    .reduce((total, { onServer, listed }) => total + onServer - listed, 0);
  const notShown = [...folders, ...allMail]
    .filter(({ syncing, onServer, listed }) => !syncing && listed > onServer)
    .reduce((total, { onServer, listed }) => total + listed - onServer, 0);
  return [
    unlisted === 0
      ? "No folder has more mails on the mail server than Remit lists, leaving out folders that are still syncing and those where that is normal."
      : `Mails on the mail server that Remit doesn't list: at least ${unlisted}.`,
    notShown === 0
      ? "No folder has more mails in Remit than the mail server shows, leaving out folders that are still syncing."
      : `Mails that Remit lists and the mail server doesn't show: at least ${notShown}. They are gone from that folder, or the server shows only a part of it. This count can't tell which.`,
    "A mail can be missing without showing here, because an old entry of a mail that is gone can hide it.",
    "A move or a sync that is still running shifts a number for a moment, so count again after some minutes.",
    "A mail that Remit could not read is counted too.",
    `Mailboxes counted: ${mailboxes}.`,
    ...(unreachable > 0 ? [`Mailboxes that could not be counted: ${unreachable}.`] : []),
    ...folders.map(folderLine),
    ...allMail.map(
      (folder) =>
        `${folderLine(folder)} Fewer is normal here. In all its folders but Junk and Trash, Remit lists ${folder.listedInLabels}, and the server keeps each of those in All Mail too. If that is far more than ${folder.onServer}, the server shows only a part of All Mail, or many of those mails are gone.`,
    ),
    ...(labelFolders > 0
      ? [
          `Other folders at Gmail and the like where Remit lists fewer, which is normal: ${labelFolders}. Remit lists a mail with several labels once, so there only Junk and Trash can show a missing mail.`,
        ]
      : []),
  ].join("\n");
};

const runAction = async (
  context: AdminContext,
  operator: Operator,
  action: AdminAction,
  targetEmail: string,
  entry: AuditEntry,
  { classification, googleClient, time, bookmark }: ActionInput,
): Promise<Outcome> => {
  const { db } = context;
  const now = Date.now();
  const audited = auditStatement(db, entry, now);
  if (action === "FindMailPoints" || action === "RestoreMail") {
    const target = await userIdOf(db, targetEmail);
    if (target === null || !(await context.settings.hasTenant(targetEmail)))
      return { ok: false, status: 404, message: `${targetEmail} has no account.` };
    if (action === "FindMailPoints") {
      const points = await context.settings.mailPoints(targetEmail, time ?? "");
      if (!points.ok) return { ok: false, status: 400, message: points.message };
      await audited.run();
      return { ok: true, message: pointsMessage(points), points: labelled(points) };
    }
    // Written first, because a restore that breaks off here can still happen later.
    await audited.run();
    const restored = await context.settings.restoreMail(targetEmail, bookmark ?? "");
    if (!restored.ok) {
      if (!restored.armed) await audit(db, { ...entry, outcome: "Refused" });
      return { ok: false, status: restored.armed ? 502 : 400, message: restored.message };
    }
    return { ok: true, message: restoredMessage(targetEmail, restored) };
  }
  if (action === "CountRemovedMailboxes") {
    const count = await context.settings.countRemovedMailboxes();
    await audited.run();
    return { ok: true, message: countMessage(count) };
  }
  if (action === "CountUnlistedMails") {
    const count = await context.settings.countUnlistedMails();
    await audited.run();
    return { ok: true, message: unlistedMessage(count) };
  }
  if (action === "SetGoogleClient") {
    const written =
      googleClient === undefined
        ? { ok: false as const, message: "Send the Google client to save." }
        : await context.settings.writeGoogleClient(googleClient, operator.email);
    if (!written.ok) {
      await auditStatement(db, { ...entry, outcome: "Refused" }, now).run();
      return { ok: false, status: 400, message: written.message };
    }
    await audited.run();
    return { ok: true };
  }
  if (action === "ClearGoogleClient") {
    await context.settings.clearGoogleClient();
    await audited.run();
    return { ok: true };
  }
  if (action === "ClearTenantClassification") {
    const target = await userIdOf(db, targetEmail);
    if (target === null || !(await context.settings.hasTenant(targetEmail)))
      return { ok: false, status: 404, message: `${targetEmail} has no account.` };
    await context.settings.clearTenantClassification(targetEmail);
    await audited.run();
    return { ok: true, message: `Cleared the classifier settings of ${targetEmail}.` };
  }
  if (action === "SetTenantClassification") {
    if (classification === undefined) {
      await auditStatement(db, { ...entry, outcome: "Refused" }, now).run();
      return { ok: false, status: 400, message: "Send the classifier settings to save." };
    }
    const target = await userIdOf(db, targetEmail);
    if (target === null || !(await context.settings.hasTenant(targetEmail)))
      return { ok: false, status: 404, message: `${targetEmail} has no account.` };
    const written = await context.settings.writeTenantClassification(targetEmail, classification);
    if (!written.ok) {
      await auditStatement(db, { ...entry, outcome: "Refused" }, now).run();
      return { ok: false, status: 400, message: written.message };
    }
    await audited.run();
    return { ok: true, message: `Saved the classifier settings of ${targetEmail}.` };
  }
  if (action === "ClearClassification") {
    await context.settings.clearClassification();
    await audited.run();
    return { ok: true, message: "Cleared the classifier override." };
  }
  if (action === "SetClassification") {
    if (classification === undefined) {
      await auditStatement(db, { ...entry, outcome: "Refused" }, now).run();
      return { ok: false, status: 400, message: "Send the classifier settings to save." };
    }
    const written = await context.settings.writeClassification(classification, operator.email);
    if (!written.ok) {
      await auditStatement(db, { ...entry, outcome: "Refused" }, now).run();
      return { ok: false, status: 400, message: written.message };
    }
    await audited.run();
    return { ok: true, message: "Saved the classifier default." };
  }
  if (action === "Invite") {
    const invited = await context.people.invitePerson({
      callerId: operator.email,
      clientIp: entry.address,
      email: targetEmail,
    });
    if (!invited.ok) return peopleFailure(invited.refusal, targetEmail);
    return { ok: true, message: `Invited ${targetEmail}.` };
  }
  if (action === "RevokeInvite") {
    const revoked = await context.people.revokeInvite({
      callerId: operator.email,
      clientIp: entry.address,
      email: targetEmail,
    });
    if (!revoked.ok) return peopleFailure(revoked.refusal, targetEmail);
    return { ok: true, message: `Revoked the invite of ${targetEmail}.` };
  }
  if (action === "RotateKeys") {
    await db.batch([
      db
        .prepare("UPDATE jwks SET expires_at = ?1 WHERE expires_at IS NULL OR expires_at > ?1")
        .bind(now),
      audited,
    ]);
    return { ok: true, message: "A new signing key starts with the next sign-in." };
  }
  if (action === "RevokeKeys") {
    await db.batch([
      db.prepare("DELETE FROM jwks"),
      db.prepare("DELETE FROM session"),
      db.prepare("DELETE FROM oauth_access_token"),
      audited,
    ]);
    return { ok: true, message: "Every signing key and every session is gone." };
  }
  const target = await userIdOf(db, targetEmail);
  if (target === null) return { ok: false, status: 404, message: `${targetEmail} has no account.` };
  const request = { callerId: operator.email, clientIp: entry.address, targetId: target.id };
  if (action === "Disable") {
    const changed = await context.people.updatePerson({
      ...request,
      status: "Disabled",
    });
    if (!changed.ok) return peopleFailure(changed.refusal, targetEmail);
    return { ok: true, message: `Disabled ${targetEmail}.` };
  }
  if (action === "Enable") {
    if (!target.banned)
      return { ok: false, status: 409, message: `${targetEmail} is not disabled.` };
    const changed = await context.people.updatePerson({
      ...request,
      status: "Active",
    });
    if (!changed.ok) return peopleFailure(changed.refusal, targetEmail);
    return { ok: true, message: `Enabled ${targetEmail}.` };
  }
  if (action === "ResetFactors") {
    const changed = await context.people.resetPersonFactors(request);
    if (!changed.ok) return peopleFailure(changed.refusal, targetEmail);
    return { ok: true, message: `Reset the factors of ${targetEmail}.` };
  }
  const changed = await context.people.signOutPerson(request);
  if (!changed.ok) return peopleFailure(changed.refusal, targetEmail);
  return { ok: true, message: `Signed ${targetEmail} out everywhere.` };
};

const peopleFailure = (refusal: LoginPeopleRefusal, email: string): Outcome => {
  if (refusal === "not_found") {
    return { ok: false, status: 404, message: `${email} was not found.` };
  }
  if (refusal === "cannot_disable_self") {
    return { ok: false, status: 409, message: "You cannot disable your own account." };
  }
  return { ok: false, status: 403, message: `The people directory refused ${refusal}.` };
};

export const runAdminAction = async (
  context: AdminContext,
  request: Request,
  body: unknown,
): Promise<Response> => {
  const session = await operatorSession(context, request);
  if (session === null) return notFound();
  const { operator } = session;
  if (stepUpMethodOf(operator) === null) {
    return json(403, {
      message: "Add a passkey or an authenticator app on the Security page first.",
    });
  }
  const parsed = actionBody.safeParse(body);
  if (!parsed.success || !isAdminAction(parsed.data.action)) {
    return json(400, { message: "Unknown admin action." });
  }
  const { adminChallengeId, assertion, totpCode, ...input } = parsed.data;
  const action = parsed.data.action;
  const targetEmail = normalizeEmail(parsed.data.targetEmail);
  const address = addressOf(request);
  const target = checkTarget(context.config, operator, action, targetEmail);
  if (!target.ok) return refuse(context, operator, action, targetEmail, address, target.message);
  const personal = userKey(operator.userId);
  const reservation = await reserveOrAudit(
    context.db,
    [personal],
    operator.email,
    operator.email,
    address,
  );
  if (!reservation.allowed) {
    return json(429, {
      message: "Too many failed confirmations. Try again later.",
      retryAt: new Date(reservation.retryAt).toISOString(),
    });
  }
  const now = Date.now();
  const binding: Binding = {
    operatorUserId: operator.userId,
    sessionId: session.sessionId,
    action,
    targetEmail,
  };
  const consumed = await consumeChallenge(context.db, adminChallengeId, binding, now);
  if (consumed === null) {
    return json(403, {
      message: "This confirmation expired or belongs to another action. Try again.",
    });
  }
  const proof: Proof | null =
    totpCode !== undefined
      ? { kind: "Totp", code: totpCode }
      : assertion !== undefined
        ? { kind: "Passkey", assertion }
        : null;
  const authContext = await context.auth.$context;
  const verified =
    proof !== null &&
    (await verifyProof(
      context.db,
      context.config,
      authContext.secretConfig,
      operator,
      consumed,
      adminChallengeId,
      proof,
      now,
    ));
  const stepUp: AuditEntry = {
    actor: operator.email,
    email: targetEmail,
    address,
    event: "AdminStepUp",
    outcome: verified ? "Succeeded" : "Refused",
  };
  await auditStatement(context.db, stepUp, now).run();
  if (!verified) {
    return json(403, { message: "The confirmation did not verify. Nothing was changed." });
  }
  await clearKey(context.db, personal);
  const outcome = await runAction(
    context,
    operator,
    action,
    targetEmail,
    {
      actor: operator.email,
      email: targetEmail,
      address,
      event: AUDIT_EVENT[action],
      outcome: "Succeeded",
    },
    input,
  );
  if (!outcome.ok) return json(outcome.status, { message: outcome.message });
  return json(200, { message: outcome.message, points: outcome.points });
};
