import { expect, it } from "vitest";
import { bootstrapOperators } from "../src/bootstrap";
import { mailerOf } from "../src/capture";
import { configOf } from "../src/config";
import { createUser, OPERATOR, testEnv } from "./helpers";

it("invites the operators of a new server, only while none of them has an account", async () => {
  const bootstrap = () =>
    bootstrapOperators(testEnv.DB, mailerOf(testEnv), configOf(testEnv), Date.now());

  expect(await bootstrap()).toBe(2);
  expect(await bootstrap()).toBe(0);
  await testEnv.DB.prepare("DELETE FROM invite").run();
  await createUser(OPERATOR);
  expect(await bootstrap()).toBe(0);
});
