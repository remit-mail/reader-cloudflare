import assert from "node:assert/strict";
import { test } from "node:test";
import type { ConnectImap, PoolAccount } from "@remit/imap-worker/process";
import { readingPool } from "../src/mail/pool.ts";

test("a read hears the folder's new UIDVALIDITY over a connection that is kept", async () => {
  let served = 1;
  let connects = 0;
  // Answers for an open folder from memory, as reader's connection does.
  const connect = (() => {
    connects += 1;
    let open: number | undefined;
    const connection = {
      isConnected: true,
      closeBox: async () => {
        open = undefined;
      },
      openBox: async () => {
        open ??= served;
        return { uidvalidity: open };
      },
    };
    return { getConnection: async () => connection, disconnect: async () => {} };
  }) as unknown as ConnectImap;
  const pool = readingPool(connect);

  const read = async (): Promise<number> => {
    const lease = pool.borrow({ accountId: "a" } as PoolAccount, {} as never);
    const { uidvalidity } = await (await lease.getConnection()).openBox("INBOX");
    await lease.release();
    return uidvalidity;
  };

  assert.equal(await read(), 1);
  served = 2;
  assert.equal(await read(), 2);
  assert.equal(connects, 1);
});
