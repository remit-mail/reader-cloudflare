import { expect, it } from "vitest";
import { call, createUser, OPERATOR, signIn } from "./helpers";

it("has no admin page, also for an operator", async () => {
  const { cookie } = await signIn((await createUser(OPERATOR)).id);
  for (const path of ["/admin", "/admin/audit", "/admin.js", "/app/admin/action"]) {
    expect((await call(path, { cookie })).status, path).toBe(404);
    expect((await call(path, { cookie, body: {} })).status, path).toBe(404);
  }
});

it("refuses requests that carry Access credentials", async () => {
  const answer = await call("/sign-in", { headers: { "CF-Access-Client-Id": "agent" } });
  expect(answer.status).toBe(403);
});
