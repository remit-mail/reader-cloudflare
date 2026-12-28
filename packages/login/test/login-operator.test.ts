import { createExecutionContext } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { API_BASE_PATH } from "../src/auth";
import { bootstrapOperators } from "../src/bootstrap";
import { mailerOf } from "../src/capture";
import { configOf } from "../src/config";
import { LoginOperator } from "../src/index";
import { requestReset } from "../src/routes/reset";
import {
  addPasskeyRow,
  call,
  createUser,
  fromAddress,
  mailDeps,
  mailsTo,
  mockPwnedPasswords,
  OPERATOR,
  PASSWORD,
  settle,
  signIn,
  testEnv,
  uniqueEmail,
  welcome,
} from "./helpers";

const loginOperator = (): LoginOperator => new LoginOperator(createExecutionContext(), testEnv);

describe("LoginOperator", () => {
  it("finds a person by email whatever its case", async () => {
    const email = uniqueEmail("person");
    await createUser(email);
    await createUser(OPERATOR);
    const login = loginOperator();

    expect(await login.isDisabled(email.toUpperCase())).toBe(false);
    expect(await login.isOperator(email)).toBe(false);
    expect(await login.isOperator(OPERATOR.toUpperCase())).toBe(true);
    expect(await login.isDisabled(uniqueEmail("stranger"))).toBe(true);

    await testEnv.DB.prepare("UPDATE user SET banned = 1 WHERE email = ?").bind(email).run();
    expect(await login.isDisabled(email)).toBe(true);
  });

  it("deletes everything a person signs in with, except the audit events", async () => {
    const { results: tables } = await testEnv.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_cf%' ESCAPE '\\'",
    ).all<{ name: string }>();
    const tablesWith = async (...values: string[]): Promise<string[]> => {
      const found = await Promise.all(
        tables.map(async ({ name }) => {
          const { results } = await testEnv.DB.prepare(`SELECT * FROM "${name}"`).all();
          const stored = JSON.stringify(results);
          return values.some((value) => stored.includes(value)) ? [name] : [];
        }),
      );
      return found.flat().sort();
    };
    const breached = mockPwnedPasswords([]);
    const joined = async (label: string) => {
      const email = uniqueEmail(label);
      const cookie = await welcome(email, PASSWORD);
      const user = await testEnv.DB.prepare("SELECT id FROM user WHERE email = ?")
        .bind(email)
        .first<{ id: string }>();
      if (user === null) throw new Error("nobody joined");
      await addPasskeyRow(user.id, crypto.randomUUID());
      expect((await call("/app/second-step/app", { method: "POST", cookie })).status).toBe(200);
      await signIn(user.id);
      expect((await requestReset(mailDeps(), fromAddress(), { email })).status).toBe(202);
      await settle();
      return { email, id: user.id };
    };
    const leaving = await joined("leaving");
    const staying = await joined("staying");
    breached.mockRestore();
    const before = await tablesWith(staying.id, staying.email);
    expect(before).toEqual(
      expect.arrayContaining(
        "account audit_event invite passkey reset_link session two_factor user".split(" "),
      ),
    );
    expect(await tablesWith(leaving.id, leaving.email)).toEqual(before);

    for (const _ of ["deleted", "already gone"]) {
      await loginOperator().deletePerson(leaving.email.toUpperCase());
    }

    expect(await tablesWith(leaving.id, leaving.email)).toEqual(["audit_event"]);
    expect(await tablesWith(staying.id, staying.email)).toEqual(before);
    const { results: events } = await testEnv.DB.prepare(
      "SELECT actor, outcome FROM audit_event WHERE email = ? AND event = 'Deleted'",
    )
      .bind(leaving.email)
      .all();
    expect(events).toEqual([{ actor: "self", outcome: "Succeeded" }]);
  });

  it("knows somebody from their first sign-in on, also when they come back with a new invite", async () => {
    const breached = mockPwnedPasswords([]);
    const email = uniqueEmail("newcomer");
    const login = loginOperator();
    for (const _ of ["first time", "after deleting it"]) {
      expect(await login.isDisabled(email)).toBe(true);
      const cookie = await welcome(email, PASSWORD);
      const session = await call(`${API_BASE_PATH}/get-session`, { cookie });
      const { user } = await session.json<{ user: { email: string } }>();
      expect(await login.isDisabled(user.email)).toBe(false);
      await login.deletePerson(email);
    }
    breached.mockRestore();
  });

  it("invites the only operator again after they deleted their account", async () => {
    const bootstrap = () =>
      bootstrapOperators(testEnv.DB, mailerOf(testEnv), configOf(testEnv), Date.now());
    if (await loginOperator().isDisabled(OPERATOR)) await createUser(OPERATOR);
    const invited = mailsTo(OPERATOR).length;
    expect(await bootstrap()).toBe(0);

    await loginOperator().deletePerson(OPERATOR);
    expect(await loginOperator().isOperator(OPERATOR)).toBe(false);

    await bootstrap();
    expect(mailsTo(OPERATOR)).toHaveLength(invited + 1);
  });
});
