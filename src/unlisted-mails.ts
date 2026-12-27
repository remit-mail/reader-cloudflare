import { CANONICAL_ROLES, resolveConfirmedMailboxForRole } from "@remit/data-ports/folder-role";
import type { MailboxSummary } from "@remit/data-ports/types";
import { isAllMail, isVirtualCopyMailbox } from "@remit/data-ports/virtual-copy";
import { CanonicalMailboxRole } from "@remit/domain-enums";
import { eq, isNull } from "drizzle-orm";
import { openAppDb } from "./db/client";
import { accounts, tenantAccountConfigs } from "./db/schema";
import type { Env } from "./env";
import { log } from "./log";
import type {
  AllMailFolder,
  UnlistedFolder,
  UnlistedMailCount,
} from "./operator-settings-contract";
import { tenantMail } from "./stubs";

interface FolderRow extends Record<string, SqlStorageValue> {
  readonly mailbox_id: string;
  readonly full_path: string;
  readonly hierarchy_delimiter: string;
  readonly special_use: string | null;
  readonly sync_status: string;
  readonly on_server: number;
  readonly listed: number;
  readonly syncing: number;
}

// One SELECT, so that no sync changes a folder between the two numbers. Reader keeps the row of
// a folder that the mail server no longer has as `gone` while its mail still has rows.
const FOLDERS = `SELECT mailbox_id, full_path, hierarchy_delimiter, special_use, sync_status,
    message_count AS on_server,
    (SELECT count(*) FROM message
      WHERE message.mailbox_id = mailbox.mailbox_id AND message.status = 'active') AS listed,
    cursor_state <> 'normal' OR coalesce(initial_sync_completed_at, 0) = 0
      OR initial_sync_completed_at < last_message_sync_at AS syncing
  FROM mailbox WHERE account_id = ? AND sync_status <> 'gone'`;

export interface MailboxFolders {
  readonly folders: readonly Omit<UnlistedFolder, "mailbox">[];
  readonly allMail: readonly Omit<AllMailFolder, "mailbox">[];
  readonly labelFolders: number;
}

/** The folders of one mailbox where Remit and the server differ. Their names stay here. */
export const unlistedIn = (sql: SqlStorage, accountId: string): MailboxFolders => {
  const all = sql
    .exec<FolderRow>(FOLDERS, accountId)
    .toArray()
    .map((row) => ({
      accountId,
      mailboxId: row.mailbox_id,
      fullPath: row.full_path,
      hierarchyDelimiter: row.hierarchy_delimiter,
      specialUse: JSON.parse(row.special_use ?? "[]") as NonNullable<MailboxSummary["specialUse"]>,
      syncStatus: row.sync_status as MailboxSummary["syncStatus"],
      onServer: row.on_server,
      listed: row.listed,
      syncing: row.syncing === 1,
    }));
  const roleOf = new Map(
    CANONICAL_ROLES.map((role) => [resolveConfirmedMailboxForRole(role, all)?.mailboxId, role]),
  );
  // Reader's own test for a server whose folders are labels. It lists a mail with several
  // labels once there. A mail in Junk or Trash has no other label.
  const hasLabels = all.some(isVirtualCopyMailbox);
  const rows = all.map((folder) => {
    const { mailboxId, onServer, listed, syncing } = folder;
    const isAll = isAllMail(folder);
    const role = isAll ? CanonicalMailboxRole.All : (roleOf.get(mailboxId) ?? ("Other" as const));
    const isLabel =
      hasLabels && role !== CanonicalMailboxRole.Junk && role !== CanonicalMailboxRole.Trash;
    return {
      isAll,
      isLabel,
      isNormal: onServer === listed || (isLabel && onServer > listed),
      count: { role, onServer, listed, syncing },
    };
  });
  const others = rows.filter(({ isAll }) => !isAll);
  const listedInLabels = rows
    .filter(({ isLabel }) => isLabel)
    .reduce((total, { count }) => total + count.listed, 0);
  return {
    folders: others.filter(({ isNormal }) => !isNormal).map(({ count }) => count),
    allMail: rows.filter(({ isAll }) => isAll).map(({ count }) => ({ ...count, listedInLabels })),
    labelFolders: others.filter(({ isNormal, count }) => isNormal && count.onServer > count.listed)
      .length,
  };
};

/** Where the mails on the mail servers and those Remit lists differ, for everybody. It only reads. */
export const countUnlistedMails = async (env: Env): Promise<UnlistedMailCount> => {
  const mailboxes = await openAppDb(env.DB)
    .select({ accountId: accounts.accountId, tenantId: tenantAccountConfigs.tenantId })
    .from(accounts)
    .leftJoin(
      tenantAccountConfigs,
      eq(tenantAccountConfigs.accountConfigId, accounts.accountConfigId),
    )
    .where(isNull(accounts.deletedAt))
    .orderBy(accounts.accountId);
  const folders: UnlistedFolder[] = [];
  const allMail: AllMailFolder[] = [];
  let labelFolders = 0;
  let unreachable = 0;
  for (const [at, { accountId, tenantId }] of mailboxes.entries()) {
    if (tenantId === null) {
      unreachable += 1;
      continue;
    }
    const found = await tenantMail(env, tenantId).unlistedMails(accountId);
    folders.push(...found.folders.map((folder) => ({ mailbox: at + 1, ...folder })));
    allMail.push(...found.allMail.map((folder) => ({ mailbox: at + 1, ...folder })));
    labelFolders += found.labelFolders;
  }
  const count = {
    mailboxes: mailboxes.length - unreachable,
    unreachable,
    folders,
    allMail,
    labelFolders,
  };
  log.info("unlisted mails counted", { event: "unlisted-mails.counted", ...count });
  return count;
};
