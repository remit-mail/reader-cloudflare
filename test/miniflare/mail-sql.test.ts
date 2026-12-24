import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { mailContract } from "../../src/commit";
import type { MailStatement } from "../../src/mail/mail-sql";

const insertLock = (mailboxId: string, ttl: number): MailStatement => ({
  sql: "INSERT INTO mailbox_lock (mailbox_id, event_name, account_id, lock_id, acquired_at, locked_by, ttl) VALUES (?, 'SYNC_MESSAGES', 'account', 'lock', 1, 'test', ?)",
  params: [mailboxId, ttl],
  method: "run",
});

const locks = (rest: Pick<MailStatement, "method" | "rowMode">): MailStatement => ({
  sql: "SELECT mailbox_id, ttl FROM mailbox_lock ORDER BY mailbox_id",
  params: [],
  ...rest,
});

it("answers in order and rolls back only the unit that fails", async () => {
  const mail = env.TENANT_MAIL.get(env.TENANT_MAIL.idFromName("mail-sql"));

  const answers = await mail.mailSql(
    [
      { statements: [locks({ method: "get" }), insertLock("a", 1), locks({ method: "all" })] },
      { statements: [insertLock("b", 2), insertLock("a", 3)] },
      { statements: [insertLock("c", 4)] },
      {
        statements: [
          locks({ method: "all", rowMode: "array" }),
          locks({ method: "all", rowMode: "object" }),
          locks({ method: "get", rowMode: "object" }),
        ],
      },
    ],
    { tenantId: "mail-sql", contract: mailContract },
  );

  expect(answers).toEqual({
    state: "Done",
    restored: undefined,
    units: [
      { state: "Done", results: [undefined, null, [["a", 1]]] },
      {
        state: "Failed",
        name: "Error",
        message: expect.stringContaining("UNIQUE constraint failed"),
      },
      { state: "Done", results: [null] },
      {
        state: "Done",
        results: [
          [
            ["a", 1],
            ["c", 4],
          ],
          [
            { mailbox_id: "a", ttl: 1 },
            { mailbox_id: "c", ttl: 4 },
          ],
          { mailbox_id: "a", ttl: 1 },
        ],
      },
    ],
  });
});

it("leaves no table locked after a get that matches several rows", async () => {
  const stub = env.TENANT_MAIL.get(env.TENANT_MAIL.idFromName("mail-sql-get"));
  const run = (sql: string, method: "get" | "run" = "run") => ({
    statements: [{ sql, params: [], method }],
  });

  const answers = await stub.mailSql(
    [
      run("CREATE TABLE kept (x)"),
      run("CREATE TABLE dropped (x)"),
      run("INSERT INTO kept VALUES (1), (2)"),
      run("SELECT x FROM kept", "get"),
      run("DROP TABLE dropped"),
    ],
    { tenantId: "mail-sql", contract: mailContract },
  );

  expect(answers).toMatchObject({ units: Array(5).fill({ state: "Done" }) });
});
