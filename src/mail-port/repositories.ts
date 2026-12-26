import { composeSqliteRepositories, type SqliteStores } from "@remit/drizzle-service";
import type { StorageService } from "@remit/storage-service";
import { CLOUDFLARE_SQLITE_LIMITS } from "../api/host-limits";
import { r2Storage } from "../api/storage";
import { openAppStore } from "../db/client";
import type { MailEnv } from "../env";
import { MemoryMailboxLock, type TenantRepositories } from "../mail/memory-mailbox-lock";
import { keepingDraftFiles, type Restored, undoableSince } from "../mail/restore";
import type { MailCall } from "./mail-call";
import { openMailStore } from "./mail-store";

interface Opened {
  readonly repositories: TenantRepositories;
  readonly storage: StorageService;
  readonly stores: SqliteStores;
}

/** Reader's repositories outside the tenant object, with the mail rows behind `call`. */
export const openRepositories = (
  env: MailEnv,
  call: MailCall,
  restored: () => Restored | undefined,
): Opened => {
  const mail = openMailStore(call, CLOUDFLARE_SQLITE_LIMITS);
  const stores = { app: openAppStore(env.DB, CLOUDFLARE_SQLITE_LIMITS), mail, search: mail };
  // A job can delete the files of a draft, which an undo may still need.
  const storage = keepingDraftFiles(r2Storage(env.MAIL, env.PUBLIC_ORIGIN), env.MAIL, () =>
    undoableSince(restored()),
  );
  const repositories = {
    ...composeSqliteRepositories(stores, { storage }),
    mailboxLock: new MemoryMailboxLock(),
  };
  return { repositories, storage, stores };
};
