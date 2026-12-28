import assert from "node:assert/strict";
import { test } from "node:test";
import type { ConnectImap } from "@remit/imap-worker/process";
import { restingPool } from "../src/mail/pool";

const account = {
  accountId: "account",
  username: "me",
  imapHost: "imap.example.test",
  imapPort: 993,
  imapTls: true,
  imapStartTls: false,
};
const credentials = { kind: "password", password: "secret" } as never;

/** A server whose log out takes until `leave`, and what happened on it. */
const mailServer = () => {
  const seen: string[] = [];
  const left = Promise.withResolvers<void>();
  const connect: ConnectImap = () => {
    const connection = { isConnected: false };
    return {
      getConnection: async () => {
        if (!connection.isConnected) seen.push("login");
        connection.isConnected = true;
        return connection as never;
      },
      disconnect: async () => {
        if (!connection.isConnected) return;
        seen.push("logout");
        await left.promise;
        connection.isConnected = false;
      },
    };
  };
  return { seen, connect, leave: left.resolve };
};

test("jobs that wait share one login, and the last one logs out", async () => {
  const { seen, connect } = mailServer();
  const pool = restingPool({ size: 1, overflow: "Wait" }, connect);
  const job = async (next?: string) => {
    if (next) pool.hold(next);
    const borrowed = pool.borrow(account, credentials);
    await borrowed.getConnection();
    seen.push("work");
    await borrowed.release();
  };

  await Promise.all([job(), job("behind")]);
  await job();
  assert.deepEqual(seen, ["login", "work", "work", "work"]);
  pool.letGo("behind");
  assert.deepEqual(seen.at(-1), "logout");
});

test("a job that comes during the logout signs in again", async () => {
  const { seen, connect, leave } = mailServer();
  const pool = restingPool({ size: 1, overflow: "Wait" }, connect);
  const first = pool.borrow(account, credentials);
  await first.getConnection();
  await first.release();

  const second = pool.borrow(account, credentials).getConnection();
  leave();

  assert.equal((await second).isConnected, true);
  assert.deepEqual(seen, ["login", "logout", "login"]);
});
