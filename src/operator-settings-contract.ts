export interface ClassificationPresetOption {
  readonly presetId: string;
  readonly label: string;
}

export type ClassificationView =
  | { readonly state: "None"; readonly presets: readonly ClassificationPresetOption[] }
  | {
      readonly state: "Configured";
      readonly presets: readonly ClassificationPresetOption[];
      readonly presetId: string;
      readonly model: string;
      readonly baseUrl: string;
      readonly dailyLimit: number;
      readonly enabled: boolean;
      readonly hasKey: boolean;
      readonly version: number;
      readonly updatedAt: number;
      readonly updatedBy: string;
    };

export interface ClassificationInput {
  readonly presetId: ClassificationPresetId;
  readonly model: string;
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly dailyLimit: number;
  readonly enabled: boolean;
}

export type ClassificationWrite =
  | { readonly ok: true }
  | { readonly ok: false; readonly message: string };

/** A point Cloudflare kept. It holds everything stored until `at`, to the second. */
export interface MailPoint {
  readonly bookmark: string;
  readonly at: number;
}

/** The exact bookmark of this moment, and the points around the time that was asked for. */
export interface MailPoints {
  readonly now: string;
  readonly before?: MailPoint;
  readonly after?: MailPoint;
}

export type MailPointsAnswer =
  | ({ readonly ok: true } & MailPoints)
  | { readonly ok: false; readonly message: string };

export type MailRestore =
  | {
      readonly ok: true;
      readonly bookmark: string;
      readonly undoBookmark: string;
      /** Mails that waited to go out at that point and now say "May have been sent". */
      readonly stoppedMails: number;
      /** When the mail that came back last changed. */
      readonly newestChange: number | null;
      readonly migrationsRunAgain: readonly string[];
    }
  | {
      readonly ok: false;
      /** The restore was started and did not finish. It can still happen. */
      readonly armed: boolean;
      readonly message: string;
    };

export interface StepCount {
  readonly step: string;
  /** Rows the step deletes or changes. */
  readonly touched: number;
  /** Of those, rows of a mailbox that still exists. */
  readonly existing: number;
  /** Of those, rows that may be of a mailbox that still exists; nothing stored says so. */
  readonly unknown: number;
}

/** What the largest mail of `smoke:dev` came to. Only dev has it. */
export interface LargeMailCheck {
  /** The size of each mail the server took. The mail is offered twice, so one is right. */
  readonly sent: readonly number[];
}

/** The mails that `smoke:dev` has moved, exported and removed. Only dev has them. */
export interface MadeUpMails {
  readonly mails: number;
  /** What every subject starts with. */
  readonly subject: string;
  /** An empty folder of the same mailbox. */
  readonly emptyFolderId: string;
}

export interface RemovedMailboxCount {
  readonly expected: number;
  readonly counted: number;
  readonly missing: number;
  readonly steps: readonly StepCount[];
  /** Removed mailboxes whose folders are still stored, because their mail was never cleaned up. */
  readonly unfinished: number;
  /** Stored mails whose folder is gone. The clean-up leaves them, so they never say stop. */
  readonly mailsWithoutFolder: number;
}

export interface UnlistedFolder {
  /** A number for this count only, so that folders of one mailbox can be told apart. */
  readonly mailbox: number;
  readonly role: CanonicalMailboxRoleValue | "Other";
  /** Mails the server said the folder has, at its last sync. */
  readonly onServer: number;
  readonly listed: number;
  /** `onServer` minus `listed`, so below 0 when Remit lists more than the server shows. */
  readonly unlisted: number;
  /** Its mails are still being read, so a difference is normal. */
  readonly syncing: boolean;
}

export interface AllMailFolder extends UnlistedFolder {
  /** Mails Remit lists in all label folders together. The server keeps each in All Mail too. */
  readonly listedInLabels: number;
}

export interface UnlistedMailCount {
  readonly mailboxes: number;
  /** Mailboxes of people whose mail database can't be found. */
  readonly unreachable: number;
  /** The folders where the two numbers differ and that is not normal. */
  readonly folders: readonly UnlistedFolder[];
  /** Each All Mail folder of a server whose folders are labels, whatever its numbers. */
  readonly allMail: readonly AllMailFolder[];
  /** Other folders that list fewer mails, which is normal because the folders are labels. */
  readonly labelFolders: number;
}

export const GOOGLE_CLIENT_ID_PATTERN = "[0-9a-z\\-]+\\.apps\\.googleusercontent\\.com";

export type GoogleServices = readonly ["Calendar"] | readonly ["Calendar", "Mail"];

/** Never says more about the secret than that there is one. */
export type GoogleClientView =
  | { readonly state: "None" }
  | {
      readonly state: "Configured";
      readonly clientId: string;
      readonly services: GoogleServices;
      readonly updatedAt: number;
      readonly updatedBy: string;
    };

export interface GoogleClientInput {
  readonly clientId: string;
  /** Empty keeps the stored secret, as long as the client ID stays the same. */
  readonly clientSecret: string;
  readonly services: GoogleServices;
}

export type GoogleClientWrite =
  | { readonly ok: true }
  | { readonly ok: false; readonly message: string };

export interface OperatorSettingsService {
  readClassification(): Promise<ClassificationView>;
  writeClassification(
    input: ClassificationInput,
    operatorEmail: string,
  ): Promise<ClassificationWrite>;
  clearClassification(): Promise<void>;
  listTenantEmails(): Promise<readonly string[]>;
  hasTenant(email: string): Promise<boolean>;
  readTenantClassification(email: string): Promise<TenantClassification>;
  writeTenantClassification(
    email: string,
    input: ClassificationInput,
  ): Promise<ClassificationWrite>;
  clearTenantClassification(email: string): Promise<void>;
  revokePersonCredentials(email: string, disabled: boolean): Promise<void>;
  mailPoints(email: string, time: string): Promise<MailPointsAnswer>;
  restoreMail(email: string, bookmark: string): Promise<MailRestore>;
  countRemovedMailboxes(): Promise<RemovedMailboxCount>;
  countUnlistedMails(): Promise<UnlistedMailCount>;
  readGoogleClient(): Promise<GoogleClientView>;
  writeGoogleClient(input: GoogleClientInput, operatorEmail: string): Promise<GoogleClientWrite>;
  clearGoogleClient(): Promise<void>;
}

import type { ClassificationPresetId, UserSettingsResponse } from "@remit/api-openapi-types";
import type { CanonicalMailboxRoleValue } from "@remit/data-ports/folder-role";

export interface TenantClassification {
  readonly email: string;
  readonly settings: UserSettingsResponse;
}
