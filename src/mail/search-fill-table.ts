import { sql } from "drizzle-orm";
import { check, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

/** How far the search index is filled, in one row. A migration that empties the index resets it. */
export const searchFillTable = sqliteTable(
  "search_fill",
  {
    searchFillId: text("search_fill_id").primaryKey(),
    state: text("state", { enum: ["Filling", "Filled"] }).notNull(),
    position: text("position"),
    indexed: integer("indexed").notNull(),
  },
  ({ searchFillId, state }) => [
    check("search_fill_only_row", sql`${searchFillId} = 'only'`),
    check("search_fill_state", sql`${state} in ('Filling', 'Filled')`),
  ],
);
