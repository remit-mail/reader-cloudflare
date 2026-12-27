import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bootstrapOperators } from "../src/bootstrap";
import { mailerOf } from "../src/capture";
import { configOf } from "../src/config";
import { countMessage, unlistedMessage } from "../src/routes/admin";
import { issueInvite } from "../src/routes/app";
import { requestFreshLink } from "../src/routes/reset";
import {
  addAuthenticatorApp,
  addPasskeyRow,
  CUT_OFF,
  call,
  classificationClears,
  classificationWrites,
  createUser,
  fromAddress,
  googleClients,
  mailDeps,
  mailRestores,
  mailsTo,
  mailTenants,
  NO_POINTS,
  OPERATOR,
  OTHER_OPERATOR,
  type SignedIn,
  settle,
  signIn,
  tenantClassificationClears,
  tenantClassifications,
  tenantClassificationWrites,
  testEnv,
  totpCode,
  UNFINISHED,
  uniqueEmail,
} from "./helpers";

const STEP_MS = 30_000;
const MID_STEP = Math.floor(Date.UTC(2026, 10, 7, 12) / STEP_MS) * STEP_MS + 10_000;

const challenge = (operator: SignedIn, action: string, targetEmail: string) =>
  call("/app/admin/challenge", { cookie: operator.cookie, body: { action, targetEmail } });

const openTotpChallenge = async (operator: SignedIn, action: string, targetEmail: string) => {
  const response = await challenge(operator, action, targetEmail);
  expect(response.status).toBe(200);
  const body = (await response.json()) as { adminChallengeId: string; method: string };
  expect(body.method).toBe("Totp");
  return body.adminChallengeId;
};

const act = (
  operator: SignedIn,
  adminChallengeId: string,
  action: string,
  targetEmail: string,
  code: string,
) =>
  call("/app/admin/action", {
    cookie: operator.cookie,
    body: { adminChallengeId, action, targetEmail, totpCode: code },
  });

const isBanned = async (email: string): Promise<boolean> => {
  const row = await testEnv.DB.prepare("SELECT banned FROM user WHERE email = ?")
    .bind(email)
    .first<{ banned: number | null }>();
  return Boolean(row?.banned);
};

const sessionsOf = async (email: string): Promise<number> => {
  const row = await testEnv.DB.prepare(
    "SELECT COUNT(*) AS count FROM session JOIN user ON user.id = session.user_id WHERE user.email = ?",
  )
    .bind(email)
    .first<{ count: number }>();
  return row?.count ?? 0;
};

const count = async (sql: string, ...values: unknown[]): Promise<number> => {
  const row = await testEnv.DB.prepare(sql)
    .bind(...values)
    .first<{ count: number }>();
  return row?.count ?? 0;
};

describe("admin step-up", () => {
  let operator: SignedIn;
  let alice: string;
  let bob: string;
  let step: number;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    step = Math.floor(MID_STEP / STEP_MS) + Math.floor(Math.random() * 1_000_000);
    vi.setSystemTime(step * STEP_MS + 10_000);
    await testEnv.DB.prepare("DELETE FROM user WHERE email IN (?, ?)")
      .bind(OPERATOR, OTHER_OPERATOR)
      .run();
    const operatorUser = await createUser(OPERATOR, { totp: true });
    operator = await signIn(operatorUser.id);
    alice = uniqueEmail("alice");
    bob = uniqueEmail("bob");
    await signIn((await createUser(alice)).id);
    await signIn((await createUser(bob)).id);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("answers 404 to a signed-in non-operator and to no session", async () => {
    const outsider = await signIn((await createUser(uniqueEmail("x"))).id);
    for (const cookie of [outsider.cookie, undefined]) {
      expect((await call("/admin", cookie ? { cookie } : {})).status).toBe(404);
      expect((await call("/admin/audit?days=7", cookie ? { cookie } : {})).status).toBe(404);
      for (const path of ["/app/admin/challenge", "/app/admin/action"]) {
        const answer = await call(path, {
          ...(cookie ? { cookie } : {}),
          body: { action: "Disable", targetEmail: alice },
        });
        expect(answer.status).toBe(404);
      }
    }
  });

  const operatorWithoutFactor = async (): Promise<SignedIn> => {
    await testEnv.DB.prepare("DELETE FROM user WHERE email = ?").bind(OPERATOR).run();
    return signIn((await createUser(OPERATOR)).id);
  };

  const openWithoutFactor = async (bare: SignedIn, action: string, targetEmail: string) => {
    const opened = await challenge(bare, action, targetEmail);
    expect(opened.status).toBe(200);
    const body = (await opened.json()) as { adminChallengeId: string; method: string };
    expect(body.method).toBe("None");
    return body.adminChallengeId;
  };

  const actWithoutProof = (
    signedIn: SignedIn,
    adminChallengeId: string,
    action: string,
    targetEmail: string,
  ) =>
    call("/app/admin/action", {
      cookie: signedIn.cookie,
      body: { adminChallengeId, action, targetEmail, method: "None" },
    });

  const confirmations = (event: string, outcome: string) =>
    count(
      "SELECT COUNT(*) AS count FROM audit_event WHERE actor = ? AND email = ? AND event = ? AND outcome = ?",
      OPERATOR,
      alice,
      event,
      outcome,
    );

  it("lets an operator without a second factor act, and says so in the audit log", async () => {
    const bare = await operatorWithoutFactor();
    expect(await (await call("/admin", { cookie: bare.cookie })).text()).toContain(alice);
    expect((await call("/admin/audit", { cookie: bare.cookie })).status).toBe(200);

    const id = await openWithoutFactor(bare, "Disable", alice);
    expect((await actWithoutProof(bare, id, "Disable", bob)).status).toBe(403);
    expect((await actWithoutProof(await signIn(bare.userId), id, "Disable", alice)).status).toBe(
      403,
    );
    expect(await isBanned(alice)).toBe(false);
    expect((await actWithoutProof(bare, id, "Disable", alice)).status).toBe(200);
    expect(await isBanned(alice)).toBe(true);
    expect((await actWithoutProof(bare, id, "Disable", alice)).status).toBe(403);

    expect(await confirmations("AdminNoSecondFactor", "Succeeded")).toBe(1);
    expect(await confirmations("AdminStepUp", "Succeeded")).toBe(0);
    expect(await confirmations("Disabled", "Succeeded")).toBe(1);
    expect((await challenge(bare, "Disable", OTHER_OPERATOR)).status).toBe(403);
  });

  it("refuses an operator with a second factor who sends none", async () => {
    const asked = await call("/app/admin/challenge", {
      cookie: operator.cookie,
      body: { action: "Disable", targetEmail: alice, method: "None" },
    });
    const { adminChallengeId, method } = (await asked.json()) as Record<string, string>;
    expect(method).toBe("Totp");
    const answer = await actWithoutProof(operator, String(adminChallengeId), "Disable", alice);
    expect(answer.status).toBe(403);
    expect(await isBanned(alice)).toBe(false);
    expect(await confirmations("AdminStepUp", "Refused")).toBe(1);
  });

  it.each([
    { factor: "passkey", add: (userId: string) => addPasskeyRow(userId, crypto.randomUUID()) },
    { factor: "authenticator app", add: addAuthenticatorApp },
  ])("asks for a $factor that was added after the action was started", async ({ add }) => {
    const bare = await operatorWithoutFactor();
    const id = await openWithoutFactor(bare, "Disable", alice);
    await add(bare.userId);
    expect((await actWithoutProof(bare, id, "Disable", alice)).status).toBe(403);
    expect(await isBanned(alice)).toBe(false);
    expect(await confirmations("AdminNoSecondFactor", "Refused")).toBe(1);
    const next = (await (await challenge(bare, "Disable", alice)).json()) as { method: string };
    expect(next.method).not.toBe("None");
  });

  it("runs a challenge only for its own action and target", async () => {
    const id = await openTotpChallenge(operator, "Disable", alice);
    const swapped = await act(operator, id, "ResetFactors", bob, await totpCode(step));
    expect(swapped.status).toBe(403);
    expect(await isBanned(alice)).toBe(false);
    expect(await isBanned(bob)).toBe(false);
    expect(await sessionsOf(bob)).toBe(1);
  });

  it("runs a challenge once", async () => {
    const id = await openTotpChallenge(operator, "Disable", alice);
    const first = await act(operator, id, "Disable", alice, await totpCode(step));
    expect(first.status).toBe(200);
    expect(await isBanned(alice)).toBe(true);
    expect(await sessionsOf(alice)).toBe(0);

    vi.setSystemTime((step + 1) * STEP_MS + 10_000);
    const again = await act(operator, id, "Disable", alice, await totpCode(step + 1));
    expect(again.status).toBe(403);
  });

  it("keeps one open challenge per operator", async () => {
    const first = await openTotpChallenge(operator, "Disable", alice);
    await openTotpChallenge(operator, "Disable", bob);
    const stale = await act(operator, first, "Disable", alice, await totpCode(step));
    expect(stale.status).toBe(403);
    expect(await isBanned(alice)).toBe(false);
    expect(
      await count(
        "SELECT COUNT(*) AS count FROM admin_challenge WHERE operator_user_id = ? AND state = 'Open'",
        operator.userId,
      ),
    ).toBe(1);
  });

  it("refuses a challenge after two minutes and from another session", async () => {
    const stale = await openTotpChallenge(operator, "SignOutEverywhere", alice);
    vi.setSystemTime(step * STEP_MS + 10_000 + 2 * 60_000 + 1);
    const late = await act(
      operator,
      stale,
      "SignOutEverywhere",
      alice,
      await totpCode(Math.floor(Date.now() / STEP_MS)),
    );
    expect(late.status).toBe(403);

    const fresh = await openTotpChallenge(operator, "SignOutEverywhere", alice);
    const otherSession = await signIn(operator.userId);
    const elsewhere = await act(
      otherSession,
      fresh,
      "SignOutEverywhere",
      alice,
      await totpCode(Math.floor(Date.now() / STEP_MS)),
    );
    expect(elsewhere.status).toBe(403);
    expect(await sessionsOf(alice)).toBe(1);
  });

  it("refuses a TOTP step that was already used, also when two requests race", async () => {
    const code = await totpCode(step);
    const first = await openTotpChallenge(operator, "SignOutEverywhere", alice);
    expect((await act(operator, first, "SignOutEverywhere", alice, code)).status).toBe(200);
    const second = await openTotpChallenge(operator, "Disable", bob);
    expect((await act(operator, second, "Disable", bob, code)).status).toBe(403);
    expect(await isBanned(bob)).toBe(false);

    vi.setSystemTime((step + 1) * STEP_MS + 10_000);
    const raceCode = await totpCode(step + 1);
    const raced = await openTotpChallenge(operator, "Disable", bob);
    const statuses = await Promise.all([
      act(operator, raced, "Disable", bob, raceCode),
      act(operator, raced, "Disable", bob, raceCode),
    ]).then((responses) => responses.map((response) => response.status).sort());
    expect(statuses).toEqual([200, 403]);
  });

  it("runs nothing when the proof fails", async () => {
    const id = await openTotpChallenge(operator, "Disable", alice);
    const wrong = (await totpCode(step)) === "000000" ? "111111" : "000000";
    const answer = await act(operator, id, "Disable", alice, wrong);
    expect(answer.status).toBe(403);
    expect(await isBanned(alice)).toBe(false);
    expect(
      await count(
        "SELECT COUNT(*) AS count FROM audit_event WHERE actor = ? AND email = ? AND event = 'AdminStepUp' AND outcome = 'Refused'",
        OPERATOR,
        alice,
      ),
    ).toBe(1);
  });

  it("slows step-ups after repeated failed proofs, apart from anonymous password failures", async () => {
    const wrong = (await totpCode(step)) === "000000" ? "111111" : "000000";
    for (let attempt = 0; attempt < 6; attempt += 1) {
      await call("/api/auth/sign-in/email", {
        body: { email: OPERATOR, password: "not it at all" },
      });
    }
    const unaffected = await openTotpChallenge(operator, "SignOutEverywhere", alice);
    expect(
      (await act(operator, unaffected, "SignOutEverywhere", alice, await totpCode(step))).status,
    ).toBe(200);

    for (let attempt = 0; attempt < 6; attempt += 1) {
      const id = await openTotpChallenge(operator, "Disable", alice);
      expect((await act(operator, id, "Disable", alice, wrong)).status).toBe(403);
    }
    const id = await openTotpChallenge(operator, "Disable", alice);
    const delayed = await act(operator, id, "Disable", alice, await totpCode(step));
    expect(delayed.status).toBe(429);
    expect(await isBanned(alice)).toBe(false);
  });

  it("refuses an action on another operator", async () => {
    const other = await createUser(OTHER_OPERATOR, { totp: true });
    await signIn(other.id);
    for (const action of ["Disable", "ResetFactors", "SignOutEverywhere"]) {
      const answer = await challenge(operator, action, OTHER_OPERATOR);
      expect(answer.status).toBe(403);
    }
    const self = await challenge(operator, "Disable", OPERATOR);
    expect(self.status).toBe(403);
    expect(await isBanned(OTHER_OPERATOR)).toBe(false);
    expect(await sessionsOf(OTHER_OPERATOR)).toBe(1);
    expect(
      await count(
        "SELECT COUNT(*) AS count FROM audit_event WHERE actor = ? AND email = ? AND outcome = 'Refused'",
        OPERATOR,
        OTHER_OPERATOR,
      ),
    ).toBe(3);
  });

  it("sets and clears the classifier default only on the operator's step-up and audits it", async () => {
    expect((await challenge(operator, "SetClassification", alice)).status).toBe(403);
    const settings = {
      presetId: "Mistral",
      model: "",
      baseUrl: "",
      apiKey: "a-classifier-key",
      dailyLimit: 200,
      enabled: true,
    };
    const writes = classificationWrites.length;
    const id = await openTotpChallenge(operator, "SetClassification", OPERATOR);
    const saved = await call("/app/admin/action", {
      cookie: operator.cookie,
      body: {
        adminChallengeId: id,
        action: "SetClassification",
        targetEmail: OPERATOR,
        totpCode: await totpCode(step),
        classification: settings,
      },
    });
    expect(saved.status).toBe(200);
    expect(classificationWrites.slice(writes)).toEqual([
      { input: settings, operatorEmail: OPERATOR },
    ]);

    expect(
      await count(
        "SELECT COUNT(*) AS count FROM audit_event WHERE actor = ? AND event = 'ClassificationSet' AND outcome = ? AND at >= ?",
        OPERATOR,
        "Succeeded",
        step * STEP_MS,
      ),
    ).toBe(1);
    expect(
      await count(
        "SELECT COUNT(*) AS count FROM audit_event WHERE actor = ? AND event = 'ClassificationSet' AND outcome = ? AND at >= ?",
        OPERATOR,
        "Refused",
        step * STEP_MS,
      ),
    ).toBe(1);

    expect((await challenge(operator, "ClearClassification", alice)).status).toBe(403);
    vi.setSystemTime((step + 1) * STEP_MS + 10_000);
    const clears = classificationClears.length;
    const clearId = await openTotpChallenge(operator, "ClearClassification", OPERATOR);
    const cleared = await act(
      operator,
      clearId,
      "ClearClassification",
      OPERATOR,
      await totpCode(step + 1),
    );
    expect(cleared.status).toBe(200);
    expect(classificationClears).toHaveLength(clears + 1);
    expect(
      await count(
        "SELECT COUNT(*) AS count FROM audit_event WHERE actor = ? AND event = 'ClassificationCleared' AND outcome = ? AND at >= ?",
        OPERATOR,
        "Succeeded",
        (step + 1) * STEP_MS,
      ),
    ).toBe(1);
  });

  it("sets and clears a tenant classifier only on the operator's step-up and audits it", async () => {
    const target = await testEnv.DB.prepare("SELECT id FROM user WHERE email = ?")
      .bind(alice)
      .first<{ id: string }>();
    expect(target).not.toBeNull();
    if (target === null) return;
    tenantClassifications.push({
      email: alice,
      settings: {
        defaultInvitationSenderChosen: false,
        classificationPresets: [
          {
            presetId: "Mistral",
            label: "Mistral",
            group: "Hosted",
            adapterShape: "ChatJsonSchema",
            defaultBaseUrl: "https://api.eu.mistral.ai/v1",
            defaultModel: "ministral-8b-latest",
            needsKey: true,
            price: { state: "NoPrice" },
          },
        ],
        classification: { state: "NotConfigured" },
        spam: {
          thresholds: { state: "Unset" },
          spamPlacement: "MoveToSpam",
          phishingPlacement: "MoveToSpam",
        },
      },
    });
    try {
      const page = await (await call("/admin", { cookie: operator.cookie })).text();
      expect(page).toContain(`/app/admin/tenant-classification?userId=${target.id}`);
      expect(page).not.toContain(`data-action="SetTenantClassification" data-target="${alice}"`);
      const settingsPage = await (
        await call(`/app/admin/tenant-classification?userId=${target.id}`, {
          cookie: operator.cookie,
        })
      ).text();
      expect(settingsPage).toContain(
        `data-action="SetTenantClassification" data-target="${alice}"`,
      );

      const settings = {
        presetId: "Mistral",
        model: "",
        baseUrl: "",
        apiKey: "a-tenant-classifier-key",
        dailyLimit: 200,
        enabled: true,
      } as const;
      const writes = tenantClassificationWrites.length;
      const id = await openTotpChallenge(operator, "SetTenantClassification", alice);
      const saved = await call("/app/admin/action", {
        cookie: operator.cookie,
        body: {
          adminChallengeId: id,
          action: "SetTenantClassification",
          targetEmail: alice,
          totpCode: await totpCode(step),
          classification: settings,
        },
      });
      expect(saved.status).toBe(200);
      expect(tenantClassificationWrites.slice(writes)).toEqual([
        {
          email: alice,
          input: settings,
        },
      ]);
      expect(
        await count(
          "SELECT COUNT(*) AS count FROM audit_event WHERE actor = ? AND email = ? AND event = 'ClassificationSet' AND outcome = 'Succeeded' AND at >= ?",
          OPERATOR,
          alice,
          step * STEP_MS,
        ),
      ).toBe(1);

      vi.setSystemTime((step + 1) * STEP_MS + 10_000);
      const clears = tenantClassificationClears.length;
      const clearId = await openTotpChallenge(operator, "ClearTenantClassification", alice);
      const cleared = await act(
        operator,
        clearId,
        "ClearTenantClassification",
        alice,
        await totpCode(step + 1),
      );
      expect(cleared.status).toBe(200);
      expect(tenantClassificationClears.slice(clears)).toEqual([alice]);
    } finally {
      tenantClassifications.splice(0);
    }
  });

  it("finds the points of a person or of the operator, only on a fresh proof", async () => {
    mailTenants.push(alice, OPERATOR);
    try {
      const find = async (email: string, at: number, time: string, proof?: string) => {
        vi.setSystemTime(at * STEP_MS + 10_000);
        const adminChallengeId = await openTotpChallenge(operator, "FindMailPoints", email);
        return call("/app/admin/action", {
          cookie: operator.cookie,
          body: {
            adminChallengeId,
            action: "FindMailPoints",
            targetEmail: email,
            totpCode: proof ?? (await totpCode(at)),
            time,
          },
        });
      };
      const found = await find(alice, step, "2026-01-31T14:02:00Z");
      expect(found.status).toBe(200);
      expect(await found.json()).toEqual({
        message: expect.stringContaining("Choose one"),
        points: [
          { label: "Last point before: 2026-01-31 14:00:40 UTC", bookmark: "before" },
          { label: "First point after: 2026-01-31 14:02:40 UTC", bookmark: "after" },
          { label: "The mail as it is now", bookmark: "now" },
        ],
      });
      const alone = await find(OPERATOR, step + 1, NO_POINTS);
      expect(await alone.json()).toEqual({
        message: expect.stringMatching(/no point before[\s\S]*no point after/),
        points: [{ label: "The mail as it is now", bookmark: "now" }],
      });
      expect((await find(alice, step + 2, "yesterday")).status).toBe(400);
      expect((await find(alice, step + 3, NO_POINTS, await totpCode(step))).status).toBe(403);
      expect((await find(bob, step + 4, NO_POINTS)).status).toBe(404);
      expect((await challenge(operator, "FindMailPoints", OTHER_OPERATOR)).status).toBe(403);
    } finally {
      mailTenants.splice(0);
    }
  });

  it("puts back the mail of a person or of the operator, not of another operator", async () => {
    await createUser(OTHER_OPERATOR, { totp: true });
    mailTenants.push(alice, OPERATOR, OTHER_OPERATOR);
    try {
      const page = await (await call("/admin", { cookie: operator.cookie })).text();
      expect(page).toContain(`<option value="${alice}">`);
      expect(page).toContain(`<option value="${OPERATOR}">`);
      expect(page).not.toContain(`<option value="${OTHER_OPERATOR}">`);

      const restores = mailRestores.length;
      const restore = async (email: string, at: number, bookmark?: string, proof?: string) => {
        vi.setSystemTime(at * STEP_MS + 10_000);
        const adminChallengeId = await openTotpChallenge(operator, "RestoreMail", email);
        return call("/app/admin/action", {
          cookie: operator.cookie,
          body: {
            adminChallengeId,
            action: "RestoreMail",
            targetEmail: email,
            totpCode: proof ?? (await totpCode(at)),
            bookmark,
          },
        });
      };
      const bookmark = "the-bookmark-of-a-point";
      const done = await restore(alice, step, bookmark);
      expect(done.status).toBe(200);
      expect(((await done.json()) as { message: string }).message).toContain("undo-bookmark");
      expect((await restore(OPERATOR, step + 1, bookmark)).status).toBe(200);
      expect(mailRestores.slice(restores)).toEqual([
        { email: alice, bookmark },
        { email: OPERATOR, bookmark },
      ]);

      expect((await restore(alice, step + 2, bookmark, await totpCode(step + 1))).status).toBe(403);
      expect((await challenge(operator, "RestoreMail", OTHER_OPERATOR)).status).toBe(403);
      expect(mailRestores).toHaveLength(restores + 2);
      expect((await restore(alice, step + 3)).status).toBe(400);
      expect((await restore(bob, step + 4, bookmark)).status).toBe(404);
      expect((await restore(alice, step + 5, UNFINISHED)).status).toBe(502);
      await expect(restore(alice, step + 6, CUT_OFF)).rejects.toThrow("cut off");
      const audited = (email: string, outcome: string) =>
        count(
          "SELECT COUNT(*) AS count FROM audit_event WHERE actor = ? AND email = ? AND event = 'MailRestored' AND outcome = ?",
          OPERATOR,
          email,
          outcome,
        );
      // One line for each restore that was started, and one more for the bookmark that was refused.
      expect(await audited(alice, "Succeeded")).toBe(4);
      expect(await audited(alice, "Refused")).toBe(1);
      expect(await audited(OTHER_OPERATOR, "Refused")).toBe(1);
    } finally {
      mailTenants.splice(0);
    }
  });

  it("counts removed mailboxes only on a fresh proof, and says when somebody is missing", async () => {
    expect((await challenge(operator, "CountRemovedMailboxes", alice)).status).toBe(403);
    const id = await openTotpChallenge(operator, "CountRemovedMailboxes", OPERATOR);
    const wrong = (await totpCode(step)) === "000000" ? "111111" : "000000";
    const unproven = await act(operator, id, "CountRemovedMailboxes", OPERATOR, wrong);
    expect(unproven.status).toBe(403);

    const again = await openTotpChallenge(operator, "CountRemovedMailboxes", OPERATOR);
    const counted = await act(
      operator,
      again,
      "CountRemovedMailboxes",
      OPERATOR,
      await totpCode(step),
    );
    expect(counted.status).toBe(200);
    const { message } = (await counted.json()) as { message: string };
    expect(message).toContain("Stop here");
    expect(message).toContain("People: 3, counted: 2, missing: 1.");
    expect(message).toContain("app: empty accounts: 4");
  });

  it("counts unlisted mails on its own proof, and keeps a folder that still syncs out of the total", async () => {
    const id = await openTotpChallenge(operator, "CountUnlistedMails", OPERATOR);
    const counted = await act(operator, id, "CountUnlistedMails", OPERATOR, await totpCode(step));
    expect(counted.status).toBe(200);
    const { message } = (await counted.json()) as { message: string };
    expect(message).toContain("that Remit doesn't list: at least 3.");
    expect(message).toContain("the mail server doesn't show: at least 15.");
    expect(message).toContain(
      "Mailbox 1, Junk: the mail server shows 40, Remit lists 37, 3 fewer.\n",
    );
    expect(message).toContain("Remit lists 100, 800 fewer. This folder is still syncing");
    expect(message).toContain(
      "Mailbox 2, Archive: the mail server shows 10, Remit lists 25, 15 more.\n",
    );
    expect(message).toContain(
      "Mailbox 2, All: the mail server shows 100, Remit lists 60, 40 fewer.",
    );
    expect(message).toContain("but Junk and Trash, Remit lists 185,");
  });

  it("leaves a folder that still syncs and All Mail out where it says that no folder differs", () => {
    const allMail = { mailbox: 1, role: "All", onServer: 9, listed: 5, syncing: false } as const;
    const message = unlistedMessage({
      mailboxes: 1,
      unreachable: 0,
      folders: [{ mailbox: 1, role: "Sent", onServer: 1, listed: 2, syncing: true }],
      allMail: [{ ...allMail, listedInLabels: 8 }],
      labelFolders: 0,
    });
    expect(message).toMatch(
      /^No folder .* still syncing and those where that is normal\.\nNo folder .* still syncing\.\n/,
    );
  });

  it("takes the Google client only on a fresh proof, and never shows or logs its secret", async () => {
    const written = (["log", "info", "warn", "error"] as const).map((level) =>
      vi.spyOn(console, level),
    );
    const googleClient = {
      clientId: "example.apps.googleusercontent.com",
      clientSecret: "the-secret-of-the-google-client",
      services: ["Calendar", "Mail"],
    };
    const save = async (at: number, body: object, proof?: string) => {
      vi.setSystemTime(at * STEP_MS + 10_000);
      const adminChallengeId = await openTotpChallenge(operator, "SetGoogleClient", OPERATOR);
      return call("/app/admin/action", {
        cookie: operator.cookie,
        body: {
          adminChallengeId,
          action: "SetGoogleClient",
          targetEmail: OPERATOR,
          totpCode: proof ?? (await totpCode(at)),
          googleClient: body,
        },
      });
    };
    const audited = (event: string, outcome: string) =>
      count(
        "SELECT COUNT(*) AS count FROM audit_event WHERE actor = ? AND event = ? AND outcome = ? AND at >= ?",
        OPERATOR,
        event,
        outcome,
        step * STEP_MS,
      );
    try {
      expect((await challenge(operator, "SetGoogleClient", alice)).status).toBe(403);
      const wrong = (await totpCode(step)) === "000000" ? "111111" : "000000";
      const unproven = await save(step, googleClient, wrong);
      expect(unproven.status).toBe(403);
      expect(googleClients).toEqual([]);

      expect((await save(step, { ...googleClient, clientSecret: "" })).status).toBe(400);
      const saved = await save(step + 1, googleClient);
      expect(saved.status).toBe(200);
      expect(googleClients).toEqual([googleClient]);
      expect(await audited("GoogleClientSet", "Succeeded")).toBe(1);

      const page = await (await call("/admin", { cookie: operator.cookie })).text();
      expect(page).toContain(googleClient.clientId);
      expect(page).toContain("on 23 December 2026 at 17:40 UTC");
      const audit = await (await call("/admin/audit?days=1", { cookie: operator.cookie })).text();
      const lines = JSON.stringify(written.map((spy) => spy.mock.calls));
      for (const seen of [await unproven.text(), await saved.text(), page, audit, lines]) {
        expect(seen).not.toContain(googleClient.clientSecret);
      }

      vi.setSystemTime((step + 2) * STEP_MS + 10_000);
      const id = await openTotpChallenge(operator, "ClearGoogleClient", OPERATOR);
      const code = await totpCode(step + 2);
      expect((await act(operator, id, "ClearGoogleClient", OPERATOR, code)).status).toBe(200);
      expect(googleClients).toEqual([]);
      expect(await audited("GoogleClientCleared", "Succeeded")).toBe(1);
    } finally {
      googleClients.splice(0);
      for (const spy of written) spy.mockRestore();
    }
  });

  it("says how many mails have no folder, and lets the clean-up go on", () => {
    const message = countMessage({
      expected: 1,
      counted: 1,
      missing: 0,
      steps: [],
      unfinished: 0,
      mailsWithoutFolder: 7,
    });
    expect(message).toContain("Nothing in this count belongs to a mailbox that still exists.");
    expect(message).toContain("Not part of this clean-up: 7 stored mails have no folder any more.");
  });

  it("revokes a pending invite so it neither redeems nor renews", async () => {
    const invitee = uniqueEmail("revoked-invite");
    const { token } = await issueInvite(testEnv.DB, invitee, OPERATOR);
    const stale = uniqueEmail("expired-invite");
    await issueInvite(testEnv.DB, stale, OPERATOR);
    await testEnv.DB.prepare("UPDATE invite SET expires_at = ? WHERE email = ?")
      .bind(Date.now() - 1000, stale)
      .run();
    const page = await (await call("/admin", { cookie: operator.cookie })).text();
    expect(page).toContain(`data-action="RevokeInvite" data-target="${invitee}"`);
    expect(page).toContain(`data-action="RevokeInvite" data-target="${stale}"`);

    const id = await openTotpChallenge(operator, "RevokeInvite", invitee);
    const revoked = await act(operator, id, "RevokeInvite", invitee, await totpCode(step));
    expect(revoked.status).toBe(200);
    expect(
      await count(
        "SELECT COUNT(*) AS count FROM audit_event WHERE actor = ? AND email = ? AND event = 'InviteRevoked' AND outcome = 'Succeeded'",
        OPERATOR,
        invitee,
      ),
    ).toBe(1);

    expect((await call("/app/invite/redeem", { body: { token } })).status).toBe(410);
    const fresh = await requestFreshLink(mailDeps(), fromAddress(), { token });
    expect(fresh.status).toBe(202);
    await settle();
    expect(mailsTo(invitee)).toHaveLength(0);
  });

  it("keeps an old signing key on rotate and drops every key on revoke", async () => {
    await testEnv.DB.prepare("DELETE FROM jwks").run();
    expect((await call("/api/auth/jwks")).status).toBe(200);
    const keys = () => count("SELECT COUNT(*) AS count FROM jwks");
    expect(await keys()).toBe(1);

    const rotate = await openTotpChallenge(operator, "RotateKeys", OPERATOR);
    expect((await act(operator, rotate, "RotateKeys", OPERATOR, await totpCode(step))).status).toBe(
      200,
    );
    expect(await keys()).toBe(1);

    vi.setSystemTime((step + 1) * STEP_MS + 10_000);
    const revoke = await openTotpChallenge(operator, "RevokeKeys", OPERATOR);
    const revoked = await act(operator, revoke, "RevokeKeys", OPERATOR, await totpCode(step + 1));
    expect(revoked.status).toBe(200);
    expect(await keys()).toBe(0);
    expect(
      await count(
        "SELECT COUNT(*) AS count FROM audit_event WHERE actor = ? AND event = 'KeysRevoked'",
        OPERATOR,
      ),
    ).toBe(1);
  });

  it("escapes stored values on the admin and audit pages", async () => {
    const hostile = `<script>alert(1)</script>${crypto.randomUUID()}@remit.test`;
    await createUser(hostile);
    await testEnv.DB.prepare(
      "INSERT INTO audit_event (audit_event_id, at, actor, email, address, event, outcome, client_id) VALUES (?, ?, 'self', ?, '<b>x</b>', 'SignIn', 'Succeeded', 'none')",
    )
      .bind(crypto.randomUUID(), Date.now(), hostile)
      .run();
    for (const path of ["/admin", "/admin/audit?days=7"]) {
      const body = await (await call(path, { cookie: operator.cookie })).text();
      expect(body).not.toContain("<script>alert(1)");
      expect(body).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    }
  });

  it("refuses requests that carry Access credentials", async () => {
    const answer = await call("/admin", {
      cookie: operator.cookie,
      headers: { "CF-Access-Client-Id": "agent" },
    });
    expect(answer.status).toBe(403);
  });

  it("bootstraps operator invites only while no operator has an account", async () => {
    const config = configOf(testEnv);
    expect(await bootstrapOperators(testEnv.DB, mailerOf(testEnv), config, Date.now())).toBe(0);
    await testEnv.DB.prepare("DELETE FROM user WHERE email IN (?, ?)")
      .bind(OPERATOR, OTHER_OPERATOR)
      .run();
    await testEnv.DB.prepare("DELETE FROM invite WHERE email IN (?, ?)")
      .bind(OPERATOR, OTHER_OPERATOR)
      .run();
    expect(await bootstrapOperators(testEnv.DB, mailerOf(testEnv), config, Date.now())).toBe(2);
    expect(await bootstrapOperators(testEnv.DB, mailerOf(testEnv), config, Date.now())).toBe(0);
  });
});
