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

export type MailRestore =
  | {
      readonly ok: true;
      readonly bookmark: string;
      readonly undoBookmark: string;
      /** Mails that waited to go out at that moment and now say "May have been sent". */
      readonly stoppedMails: number;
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
  restoreMail(email: string, moment: string): Promise<MailRestore>;
  countRemovedMailboxes(): Promise<RemovedMailboxCount>;
}

import type { ClassificationPresetId, UserSettingsResponse } from "@remit/api-openapi-types";

export interface TenantClassification {
  readonly email: string;
  readonly settings: UserSettingsResponse;
}
