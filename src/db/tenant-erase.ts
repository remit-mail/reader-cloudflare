import type { AccountConfigRemoval } from "@remit/data-ports";
import { and, eq, exists } from "drizzle-orm";
import { getTableConfig, type SQLiteColumn, SQLiteTable } from "drizzle-orm/sqlite-core";
import type { AppStore } from "./client";
import * as appTables from "./schema";

const TENANT_COLUMN = "tenant_id";

interface TenantTable {
  readonly table: SQLiteTable;
  readonly tenantColumn: SQLiteColumn;
}

const TENANT_TABLES: readonly TenantTable[] = Object.values(appTables).flatMap((table) => {
  if (!(table instanceof SQLiteTable)) return [];
  const tenantColumn = getTableConfig(table).columns.find(
    (column) => column.name === TENANT_COLUMN,
  );
  return tenantColumn === undefined ? [] : [{ table, tenantColumn }];
});

/** Deletes the rows of a tenant only while its account config carries the mark of this removal. */
export const eraseTenantRows = async (
  app: AppStore,
  tenantId: string,
  { accountConfigId, deletedAt }: AccountConfigRemoval,
): Promise<void> => {
  const { accountConfigs } = appTables;
  const isOfRemoval = exists(
    app.db
      .select()
      .from(accountConfigs)
      .where(
        and(
          eq(accountConfigs.accountConfigId, accountConfigId),
          // Reader's type always holds a number, but reads as optional under `exactOptionalPropertyTypes`.
          eq(accountConfigs.deletedAt, deletedAt as number),
        ),
      ),
  );
  await app.batch(
    TENANT_TABLES.map(({ table, tenantColumn }) =>
      app.db.delete(table).where(and(eq(tenantColumn, tenantId), isOfRemoval)),
    ),
  );
};
