// Cloudflare's restore does not work on a local copy. This stands in for it: every
// bookmark is a copy of the object's whole storage, and the object that starts next
// begins with the copy a restore was armed with. As on Cloudflare, a lookup by time
// finds only points, never a bookmark that was asked for, and none from before the first.

const KEPT_MS = 30 * 24 * 60 * 60_000;

const TABLES = `SELECT name FROM sqlite_master WHERE type = 'table'
  AND name NOT GLOB '_cf*' AND name NOT GLOB 'sqlite*' AND name NOT GLOB '*thread_message_fts*'`;

interface Copy {
  /** When Cloudflare made this point by itself. An asked bookmark has no time. */
  readonly pointAt?: number;
  readonly tables: ReadonlyMap<string, readonly Record<string, SqlStorageValue>[]>;
  readonly keys: ReadonlyMap<string, unknown>;
}

interface History {
  readonly copies: Map<string, Copy>;
  armed?: string;
}

const histories = new Map<string, History>();

const historyOf = (objectId: string): History => {
  const known = histories.get(objectId) ?? { copies: new Map() };
  histories.set(objectId, known);
  return known;
};

const tablesOf = ({ sql }: DurableObjectStorage): string[] =>
  sql
    .exec<{ name: string }>(TABLES)
    .toArray()
    .map(({ name }) => name);

const copyNow = (objectId: string, storage: DurableObjectStorage, pointAt?: number): string => {
  const { copies } = historyOf(objectId);
  const bookmark = `${String(copies.size).padStart(8, "0")}-00000000-00000000-${"0".repeat(32)}`;
  copies.set(bookmark, {
    ...(pointAt !== undefined && { pointAt }),
    tables: new Map(
      tablesOf(storage).map((name) => [
        name,
        storage.sql.exec(`SELECT * FROM "${name}"`).toArray(),
      ]),
    ),
    keys: new Map(storage.kv.list()),
  });
  return bookmark;
};

const putBack = (storage: DurableObjectStorage, { tables, keys }: Copy): void => {
  for (const name of tablesOf(storage)) {
    storage.sql.exec(`DELETE FROM "${name}"`);
    for (const row of tables.get(name) ?? []) {
      const columns = Object.keys(row);
      storage.sql.exec(
        `INSERT INTO "${name}" (${columns.map((column) => `"${column}"`)}) VALUES (${columns.map(() => "?")})`,
        ...Object.values(row),
      );
    }
  }
  for (const [key] of [...storage.kv.list()]) storage.kv.delete(key);
  for (const [key, value] of keys) storage.kv.put(key, value);
};

/** Makes a point of the object as it is now. */
export const remember = ({ id, storage }: DurableObjectState, at = Date.now()): string =>
  copyNow(id.toString(), storage, at);

/** Gives the storage of a starting object Cloudflare's restore methods. */
export const withPointInTime = ({ id, storage }: DurableObjectState): void => {
  const history = historyOf(id.toString());
  const copy = history.armed === undefined ? undefined : history.copies.get(history.armed);
  delete history.armed;
  if (copy !== undefined) storage.transactionSync(() => putBack(storage, copy));
  Object.defineProperties(storage, {
    getBookmarkForTime: {
      configurable: true,
      value: async (time: number) => {
        const [bookmark] =
          [...history.copies].findLast(([, { pointAt = Infinity }]) => pointAt <= time) ?? [];
        if (time < Date.now() - KEPT_MS) throw new Error("more than 30 days ago");
        if (bookmark === undefined) throw new Error("no bookmark that old");
        return bookmark;
      },
    },
    getCurrentBookmark: { value: async () => copyNow(id.toString(), storage) },
    onNextSessionRestoreBookmark: {
      value: async (bookmark: string) => {
        if (!history.copies.has(bookmark)) throw new Error("no such bookmark");
        history.armed = bookmark;
        return copyNow(id.toString(), storage);
      },
    },
  });
};
