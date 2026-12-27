import { LOGIN_MAIL_PATH } from "../src/api/paths.ts";
import { accessHeaders, type Target } from "./dev-api.ts";
import { runOperator } from "./run-operator.ts";
import { DEV } from "./stages.mjs";

const STEP = "invitation";

const fail = (what: string): never => {
  console.error(`${STEP}: ${what}`);
  process.exit(1);
};

/** Dev stores its login mail, so nobody gets this invitation, and the link can be read. */
export const checkInvitation = async (target: Target, loginUrl: string): Promise<void> => {
  const email = `smoke-${Date.now()}@example.com`;
  runOperator(DEV, "invite", email);
  const captured = await fetch(new URL(LOGIN_MAIL_PATH, target.appUrl), {
    headers: accessHeaders(target),
    redirect: "manual",
  });
  if (captured.status !== 200) fail(`GET ${LOGIN_MAIL_PATH} answered ${captured.status}`);
  const { messages } = (await captured.json()) as {
    messages: { recipient: string; body: string }[];
  };
  const mail = messages.find(({ recipient }) => recipient === email);
  const token = /\/invite#(\S+)/.exec(mail?.body ?? "")?.[1];
  if (token === undefined) return fail("the login Worker mailed no link");

  const expectLink = async (when: string, expected: number) => {
    const { status } = await fetch(new URL("/app/invite/lookup", loginUrl), {
      method: "POST",
      headers: { origin: new URL(loginUrl).origin, "content-type": "application/json" },
      body: JSON.stringify({ token }),
    });
    if (status !== expected) fail(`${when}: the link answered ${status}, not ${expected}`);
    console.log(`${STEP}: ${when}: ok`);
  };
  await expectLink("the link works", 200);
  runOperator(DEV, "revoke-invite", email);
  await expectLink("the link stopped working", 410);
};
