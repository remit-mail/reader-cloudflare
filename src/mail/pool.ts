import { AsyncLocalStorage } from "node:async_hooks";
import {
  type ConnectImap,
  type ConnectionPool,
  type ConnectionPoolOptions,
  type ConnectionScope,
  createConnectionPool,
} from "@remit/imap-worker/process";

export interface PoolMeter {
  waitedMs: number;
}

const meters = new AsyncLocalStorage<PoolMeter>();

export const metered = <T>(meter: PoolMeter, run: () => Promise<T>): Promise<T> =>
  meters.run(meter, run);

export interface RestingPool extends ConnectionPool {
  /** Keeps the connections open until `letGo` gets the same holder. */
  readonly hold: (holder: unknown) => void;
  readonly letGo: (holder: unknown) => void;
}

/**
 * Logs out once nobody holds the pool, because an open connection keeps a Durable Object awake
 * and Cloudflare counts that time. Every borrower holds it too.
 */
export const restingPool = (options: ConnectionPoolOptions, connect: ConnectImap): RestingPool => {
  const holders = new Set<unknown>();
  const open = new Set<ConnectionScope>();
  let loggedOut: Promise<unknown> = Promise.resolve();
  const hold = (holder: unknown): void => {
    holders.add(holder);
  };
  const letGo = (holder: unknown): void => {
    holders.delete(holder);
    if (holders.size > 0 || open.size === 0) return;
    loggedOut = Promise.all([...open].map((scope) => scope.disconnect()));
    open.clear();
  };
  const grantedAt = new Map<string, number>();
  const granting: ConnectImap = (account, credentials) => {
    const scope = connect(account, credentials);
    return {
      getConnection: () => {
        grantedAt.set(account.accountId, Date.now());
        open.add(scope);
        return scope.getConnection();
      },
      disconnect: () => {
        open.delete(scope);
        return scope.disconnect();
      },
    };
  };
  const pool = createConnectionPool(options, granting);
  return {
    hold,
    letGo,
    borrow: (account, credentials) => {
      const borrowed = pool.borrow(account, credentials);
      return {
        getConnection: async () => {
          const askedAt = Date.now();
          hold(borrowed);
          // Until then the pool would lend the connection that is logging out.
          await loggedOut;
          const connection = await borrowed.getConnection();
          const granted = grantedAt.get(account.accountId);
          if (granted === undefined) {
            throw new Error(`the pool lent ${account.accountId} a connection it never granted`);
          }
          const meter = meters.getStore();
          if (meter !== undefined) meter.waitedMs += granted - askedAt;
          return connection;
        },
        release: async () => {
          await borrowed.release();
          letGo(borrowed);
        },
      };
    },
  };
};
