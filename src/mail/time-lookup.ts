import type { TimeLookupAnswer, TimeLookupStep } from "./time-lookup-step";

// Measures on dev how far Cloudflare's lookup by time is off, for #335. It goes out
// again once the numbers are in that issue.

const TABLE = "time_lookup_probe";

export const runTimeLookupStep = async (
  storage: DurableObjectStorage,
  step: TimeLookupStep,
): Promise<TimeLookupAnswer> => {
  const { sql } = storage;
  switch (step.kind) {
    case "Start":
      sql.exec(`DROP TABLE IF EXISTS ${TABLE}`);
      sql.exec(`CREATE TABLE ${TABLE} (id INTEGER PRIMARY KEY, body BLOB NOT NULL)`);
      return {};
    case "Write": {
      const at = Date.now();
      const { id: row } = sql
        .exec<{ id: number }>(`INSERT INTO ${TABLE} (body) VALUES (randomblob(4096)) RETURNING id`)
        .one();
      // The bookmark must hold this row, so the row is stored first.
      await storage.sync();
      return { row, at, bookmark: step.bookmark ? await storage.getCurrentBookmark() : null };
    }
    case "Lookup":
      return {
        bookmarks: await Promise.all(step.times.map((time) => storage.getBookmarkForTime(time))),
      };
    case "Rows":
      // A restore can land before the table was made. That is a result too.
      if (sql.exec("SELECT 1 FROM sqlite_master WHERE name = ?", TABLE).toArray().length === 0) {
        return { rows: 0, last: null };
      }
      return sql
        .exec<{ rows: number; last: number | null }>(
          `SELECT count(*) AS rows, max(id) AS last FROM ${TABLE}`,
        )
        .one();
    case "Restore":
      return { undoBookmark: await storage.onNextSessionRestoreBookmark(step.bookmark) };
    case "Finish":
      sql.exec(`DROP TABLE IF EXISTS ${TABLE}`);
      // An alarm that came back with the database does not run until it is set again.
      if ((await storage.getAlarm()) !== null) await storage.setAlarm(Date.now());
      return {};
  }
};
