import { env as baseEnv, waitUntil } from "cloudflare:workers";
import { createOTP } from "@better-auth/utils/otp";
import { hashPassword, makeSignature, symmetricEncrypt } from "better-auth/crypto";
import { vi } from "vitest";
import type {
  ClassificationInput,
  ClassificationView,
  GoogleClientInput,
  OperatorSettingsService,
  TenantClassification,
} from "../../../src/operator-settings-contract";
import { createAuth } from "../src/auth";
import { mailerOf } from "../src/capture";
import { configOf } from "../src/config";
import type { Env } from "../src/env";
import worker from "../src/index";
import { issueInvite } from "../src/routes/app";
import type { MailDeps } from "../src/routes/reset";

export const OPERATOR = "operator@remit.test";
export const OTHER_OPERATOR = "second-operator@remit.test";
export const ORIGIN = "http://localhost:8791";
export const PASSWORD = "correct horse battery staple";
const SECRET = "test-login-auth-secret-of-enough-length-0123456789";

export interface SentMail {
  readonly to: unknown;
  readonly text: string;
}

export const sent: SentMail[] = [];

export interface ClassificationWriteCall {
  readonly input: ClassificationInput;
  readonly operatorEmail: string;
}

export const classificationWrites: ClassificationWriteCall[] = [];
export const classificationClears: string[] = [];
export const tenantClassificationWrites: Array<{
  readonly email: string;
  readonly input: ClassificationInput;
}> = [];
export const UNFINISHED = "a bookmark whose restore does not finish";
export const CUT_OFF = "a bookmark whose restore is cut off";
export const NO_POINTS = "a time without a point on either side, Z";
export const mailRestores: Array<{ readonly email: string; readonly bookmark: string }> = [];
export const mailTenants: string[] = [];
export const tenantClassificationClears: string[] = [];
export const googleClients: GoogleClientInput[] = [];
export const tenantClassifications: TenantClassification[] = [];

const NO_CLASSIFIER: ClassificationView = { state: "None", presets: [] };

const operatorSettings: OperatorSettingsService = {
  readClassification: async () => NO_CLASSIFIER,
  writeClassification: async (input, operatorEmail) => {
    classificationWrites.push({ input, operatorEmail });
    return { ok: true };
  },
  clearClassification: async () => {
    classificationClears.push("cleared");
  },
  listTenantEmails: async () => [
    ...tenantClassifications.map(({ email }) => email),
    ...mailTenants,
  ],
  hasTenant: async (email) =>
    mailTenants.includes(email) || tenantClassifications.some((tenant) => tenant.email === email),
  readTenantClassification: async (email) => {
    const tenant = tenantClassifications.find((candidate) => candidate.email === email);
    if (tenant === undefined) throw new Error(`tenant ${email} was not found`);
    return tenant;
  },
  writeTenantClassification: async (email, input) => {
    tenantClassificationWrites.push({ email, input });
    return { ok: true };
  },
  clearTenantClassification: async (email) => {
    tenantClassificationClears.push(email);
  },
  revokePersonCredentials: async () => {},
  readGoogleClient: async () => {
    const [stored] = googleClients;
    if (stored === undefined) return { state: "None" };
    const { clientId, services } = stored;
    return {
      state: "Configured",
      clientId,
      services,
      updatedAt: Date.UTC(2026, 11, 23, 17, 40),
      updatedBy: OPERATOR,
    };
  },
  writeGoogleClient: async (input) => {
    if (input.clientSecret === "") return { ok: false, message: "Enter the client secret." };
    googleClients.splice(0, 1, input);
    return { ok: true };
  },
  clearGoogleClient: async () => {
    googleClients.splice(0);
  },
  mailPoints: async (_email, time) => {
    if (!time.endsWith("Z")) return { ok: false, message: "Give a time in UTC." };
    if (time === NO_POINTS) return { ok: true, now: "now" };
    return {
      ok: true,
      now: "now",
      before: { bookmark: "before", at: Date.UTC(2026, 0, 31, 14, 0, 40) },
      after: { bookmark: "after", at: Date.UTC(2026, 0, 31, 14, 2, 40) },
    };
  },
  restoreMail: async (email, bookmark) => {
    mailRestores.push({ email, bookmark });
    if (bookmark === "") return { ok: false, armed: false, message: "Give a bookmark." };
    if (bookmark === UNFINISHED) return { ok: false, armed: true, message: "It can still happen." };
    if (bookmark === CUT_OFF) throw new Error("the call was cut off");
    return {
      ok: true,
      bookmark,
      undoBookmark: "undo-bookmark",
      stoppedMails: 2,
      newestChange: Date.UTC(2026, 0, 31, 14, 0, 12),
      migrationsRunAgain: ["a_migration"],
    };
  },
  countRemovedMailboxes: async () => ({
    expected: 3,
    counted: 2,
    missing: 1,
    steps: [{ step: "app: empty accounts", touched: 4, existing: 0, unknown: 0 }],
    unfinished: 0,
    mailsWithoutFolder: 0,
  }),
  countUnlistedMails: async () => ({
    mailboxes: 2,
    unreachable: 0,
    folders: [
      { mailbox: 1, role: "Junk", onServer: 40, listed: 37, syncing: false },
      { mailbox: 2, role: "Other", onServer: 900, listed: 100, syncing: true },
      { mailbox: 2, role: "Archive", onServer: 10, listed: 25, syncing: false },
    ],
    allMail: [
      {
        mailbox: 2,
        role: "All",
        onServer: 100,
        listed: 60,
        syncing: false,
        listedInLabels: 185,
      },
    ],
    labelFolders: 0,
  }),
};

export const testEnv: Env = {
  ...(baseEnv as Env),
  LOGIN_ORIGIN: ORIGIN,
  OPERATOR_EMAILS: `${OPERATOR},${OTHER_OPERATOR}`,
  LOGIN_AUTH_SECRET: { get: async () => SECRET } as SecretsStoreSecret,
  OPERATOR_SETTINGS: operatorSettings,
  EMAIL: {
    send: async (message: { to?: unknown; text?: unknown }) => {
      sent.push({ to: message.to, text: String(message.text) });
      return { messageId: `test-${sent.length}` };
    },
  } as unknown as SendEmail,
};

const octet = (): number => Math.floor(Math.random() * 254) + 1;

export const randomAddress = (): string => `10.${octet()}.${octet()}.${octet()}`;

export interface CallInit {
  readonly method?: string;
  readonly body?: unknown;
  readonly cookie?: string;
  readonly address?: string;
  readonly headers?: Record<string, string>;
  readonly env?: Env;
}

export const call = (path: string, init: CallInit = {}): Promise<Response> =>
  worker.fetch(
    new Request(`${ORIGIN}${path}`, {
      method: init.method ?? (init.body === undefined ? "GET" : "POST"),
      headers: {
        origin: ORIGIN,
        "cf-connecting-ip": init.address ?? randomAddress(),
        ...(init.body === undefined ? {} : { "content-type": "application/json" }),
        ...(init.cookie ? { cookie: init.cookie } : {}),
        ...init.headers,
      },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    }),
    init.env ?? testEnv,
  );

export const cookiesOf = (response: Response): string =>
  response.headers
    .getSetCookie()
    .map((cookie) => cookie.split(";")[0] ?? "")
    .filter((pair) => !pair.endsWith("="))
    .join("; ");

export const TOTP_SECRET = "a-totp-secret-for-tests";

export interface SignedIn {
  readonly userId: string;
  readonly sessionId: string;
  readonly cookie: string;
}

export const auth = () => createAuth(testEnv, waitUntil);

export const uniqueEmail = (label: string): string => `${label}-${crypto.randomUUID()}@remit.test`;

export const addAuthenticatorApp = async (userId: string): Promise<void> => {
  const context = await (await auth()).$context;
  await testEnv.DB.batch([
    testEnv.DB.prepare(
      "INSERT INTO two_factor (id, secret, backup_codes, user_id, verified) VALUES (?, ?, ?, ?, 1)",
    ).bind(
      crypto.randomUUID(),
      await symmetricEncrypt({ key: context.secretConfig, data: TOTP_SECRET }),
      "",
      userId,
    ),
    testEnv.DB.prepare("UPDATE user SET two_factor_enabled = 1 WHERE id = ?").bind(userId),
  ]);
};

export const createUser = async (
  email: string,
  options: { totp?: boolean; password?: string } = {},
) => {
  const context = await (await auth()).$context;
  const user = await context.internalAdapter.createUser(
    { email, name: email, emailVerified: true },
    { method: "email-password" },
  );
  if (options.password) {
    await context.internalAdapter.linkAccount({
      userId: user.id,
      providerId: "credential",
      accountId: user.id,
      password: await hashPassword(options.password),
    });
  }
  if (options.totp) await addAuthenticatorApp(user.id);
  return user;
};

export const addPasskeyRow = async (userId: string, credentialId: string): Promise<void> => {
  await testEnv.DB.prepare(
    "INSERT INTO passkey (id, public_key, user_id, credential_id, counter, device_type, backed_up) VALUES (?, 'AA==', ?, ?, 0, 'singleDevice', 0)",
  )
    .bind(crypto.randomUUID(), userId, credentialId)
    .run();
};

export const signIn = async (userId: string): Promise<SignedIn> => {
  const context = await (await auth()).$context;
  const session = await context.internalAdapter.createSession(userId);
  const signed = encodeURIComponent(
    `${session.token}.${await makeSignature(session.token, SECRET)}`,
  );
  return { userId, sessionId: session.id, cookie: `better-auth.session_token=${signed}` };
};

export const totpCode = (step: number): Promise<string> => createOTP(TOTP_SECRET).hotp(step);

const sha1Hex = async (value: string): Promise<string> =>
  Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-1", new TextEncoder().encode(value))),
    (byte) => byte.toString(16).padStart(2, "0"),
  )
    .join("")
    .toUpperCase();

export const mockPwnedPasswords = (pwned: readonly string[] | "unreachable") => {
  const original = globalThis.fetch;
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!url.startsWith("https://api.pwnedpasswords.com/range/")) return original(input, init);
    if (pwned === "unreachable") return new Response("unavailable", { status: 503 });
    const prefix = url.slice(-5);
    const lines = await Promise.all(
      pwned.map(async (password) => {
        const hash = await sha1Hex(password);
        return hash.startsWith(prefix) ? `${hash.slice(5)}:42` : "";
      }),
    );
    return new Response(["0000000000000000000000000000000000A:0", ...lines].join("\r\n"));
  });
};

const background: Promise<unknown>[] = [];

export const mailDeps = (env: Env = testEnv): MailDeps => ({
  db: env.DB,
  config: configOf(env),
  email: mailerOf(env),
  waitUntil: (promise) => {
    background.push(promise);
  },
});

export const settle = async (): Promise<void> => {
  await Promise.all(background.splice(0));
};

export const fromAddress = (address: string = randomAddress()): Request =>
  new Request(ORIGIN, { method: "POST", headers: { "cf-connecting-ip": address } });

export const mailsTo = (email: string): SentMail[] =>
  sent.filter((message) => message.to === email);

export const linkIn = (mail: SentMail | undefined, path: string): string | undefined =>
  mail?.text.match(new RegExp(`${path}#([A-Za-z0-9_-]+)`))?.[1];

export const welcome = async (
  email: string,
  password: string,
  env: Env = testEnv,
): Promise<string> => {
  const { token } = await issueInvite(env.DB, email, "test");
  const redeemed = await call("/app/invite/redeem", { body: { token }, env });
  const answer = await call("/app/welcome/password", {
    cookie: cookiesOf(redeemed),
    body: { password },
    env,
  });
  if (answer.status !== 200) throw new Error(`welcome answered ${answer.status}`);
  return cookiesOf(answer);
};
