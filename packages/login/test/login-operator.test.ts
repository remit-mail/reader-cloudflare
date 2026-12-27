import { createExecutionContext } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { LoginOperator } from "../src/index";
import { createUser, OPERATOR, testEnv, uniqueEmail } from "./helpers";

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
});
