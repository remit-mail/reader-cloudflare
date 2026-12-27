import { createExecutionContext } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { Env } from "../src/env";
import { LoginOperator } from "../src/index";
import { requestFreshLink } from "../src/routes/reset";
import {
  addPasskeyRow,
  call,
  createUser,
  fromAddress,
  linkIn,
  mailDeps,
  mailsTo,
  settle,
  signIn,
  testEnv,
  uniqueEmail,
} from "./helpers";

const revokedCredentials: Array<readonly [email: string, disabled: boolean]> = [];

const env: Env = {
  ...testEnv,
  OPERATOR_SETTINGS: {
    ...testEnv.OPERATOR_SETTINGS,
    revokePersonCredentials: async (email, disabled) => {
      revokedCredentials.push([email, disabled]);
    },
  },
};

const operator = (using: Env = env): LoginOperator =>
  new LoginOperator(createExecutionContext(), using);

const count = async (from: string, value: string): Promise<number> => {
  const row = await testEnv.DB.prepare(`SELECT COUNT(*) AS count FROM ${from} = ?`)
    .bind(value)
    .first<{ count: number }>();
  return row?.count ?? 0;
};

const auditOf = async (email: string) =>
  (
    await testEnv.DB.prepare("SELECT actor, event, outcome FROM audit_event WHERE email = ?")
      .bind(email)
      .all()
  ).results;

const byCommand = (event: string) => ({ actor: "command", event, outcome: "Succeeded" });

const redeem = (token: string | undefined): Promise<Response> =>
  call("/app/invite/redeem", { body: { token } });

const signedInPerson = async () => {
  const user = await createUser(uniqueEmail("person"), { totp: true });
  await addPasskeyRow(user.id, crypto.randomUUID());
  await signIn(user.id);
  return user;
};

describe("people through the command", () => {
  it("mails an invitation, and a second one replaces the first link", async () => {
    const email = uniqueEmail("invited");
    expect(await operator().invitePerson(email.toUpperCase())).toEqual({ ok: true });
    expect(await operator().invitePerson(email)).toEqual({ ok: true });
    const [first, second] = mailsTo(email).map((mail) => linkIn(mail, "/invite"));
    expect((await redeem(first)).status).toBe(410);
    expect((await redeem(second)).status).toBe(200);
    expect(await auditOf(email)).toContainEqual(byCommand("InviteIssued"));
  });

  it("leaves no open invitation when the mail is refused", async () => {
    const email = uniqueEmail("unreachable");
    const send = async () => {
      throw new Error("no such mailbox");
    };
    const answer = await operator({ ...env, EMAIL: { send } as unknown as SendEmail }).invitePerson(
      email,
    );
    expect(answer).toEqual({
      ok: false,
      message: "The invitation was not sent: no such mailbox",
    });
    expect(await count("invite WHERE state = 'Open' AND email", email)).toBe(0);
    expect(await auditOf(email)).toEqual([]);
  });

  it("invites nobody who has an account", async () => {
    const { email } = await createUser(uniqueEmail("member"));
    expect((await operator().invitePerson(email)).ok).toBe(false);
    expect(mailsTo(email)).toHaveLength(0);
  });

  it("takes an invitation back, so its link neither redeems nor renews", async () => {
    const email = uniqueEmail("revoked");
    await operator().invitePerson(email);
    const token = linkIn(mailsTo(email)[0], "/invite") ?? "";
    expect(await operator().revokeInvite(email)).toEqual({ ok: true });
    expect((await redeem(token)).status).toBe(410);
    expect((await requestFreshLink(mailDeps(), fromAddress(), { token })).status).toBe(202);
    await settle();
    expect(mailsTo(email)).toHaveLength(1);
    expect(await auditOf(email)).toContainEqual(byCommand("InviteRevoked"));
    expect((await operator().revokeInvite(email)).ok).toBe(false);
  });

  it("disables a person, which ends what they have open, and enables them again", async () => {
    const { id, email } = await signedInPerson();
    expect(await operator().disablePerson(email)).toEqual({ ok: true });
    expect(await operator().isDisabled(email)).toBe(true);
    expect(await count("session WHERE user_id", id)).toBe(0);
    expect(revokedCredentials).toContainEqual([email, true]);
    expect(await operator().enablePerson(email)).toEqual({ ok: true });
    expect(await operator().isDisabled(email)).toBe(false);
    expect(await auditOf(email)).toEqual([byCommand("Disabled"), byCommand("Enabled")]);
  });

  it("resets the factors of a person and signs them out", async () => {
    const { id, email } = await signedInPerson();
    expect(await operator().resetFactors(email)).toEqual({ ok: true });
    for (const from of ["two_factor", "passkey", "session"]) {
      expect(await count(`${from} WHERE user_id`, id)).toBe(0);
    }
    expect(await count("user WHERE two_factor_enabled = 1 AND id", id)).toBe(0);
    expect(revokedCredentials).toContainEqual([email, false]);
    expect(await auditOf(email)).toEqual([byCommand("FactorReset")]);
  });

  it("refuses an address without an account, and writes nothing", async () => {
    const email = uniqueEmail("stranger");
    const login = operator();
    for (const answer of [
      await login.disablePerson(email),
      await login.enablePerson(email),
      await login.resetFactors(email),
    ]) {
      expect(answer).toEqual({ ok: false, message: `${email} has no account.` });
    }
    expect(await auditOf(email)).toEqual([]);
  });
});
