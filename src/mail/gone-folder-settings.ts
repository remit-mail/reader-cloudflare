import { deriveAccountConfigId } from "@remit/data-ports/id";
import { dropSettingsOfGoneFolders, type SqliteStores } from "@remit/drizzle-service";
import { log, withLogContext } from "../log";

const DROPPED_KEY = "goneFolderSettingsDropped";

const isDropped = ({ kv }: DurableObjectStorage): boolean => kv.get(DROPPED_KEY) === true;

// Mailboxes removed by an earlier version left the settings of their folders in
// the app database. Only this object knows which folders are left, so each one
// deletes its own person's, once, in an alarm and not during a request.
export const resumeGoneFolderSettings = async (storage: DurableObjectStorage): Promise<void> => {
  if (isDropped(storage) || (await storage.getAlarm()) !== null) return;
  await storage.setAlarm(Date.now());
};

export const dropGoneFolderSettings = async (
  { id, storage }: DurableObjectState,
  stores: SqliteStores,
): Promise<void> => {
  if (isDropped(storage)) return;
  const tenantId = id.name;
  if (tenantId === undefined) throw new Error("the settings clean-up needs an object with a name");
  await dropSettingsOfGoneFolders(stores, deriveAccountConfigId(tenantId));
  storage.kv.put(DROPPED_KEY, true);
  withLogContext({ tenantId }, () => log.info("settings of gone folders dropped"));
};
