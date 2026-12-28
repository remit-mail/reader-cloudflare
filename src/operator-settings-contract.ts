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

export interface OperatorSettingsService {
  /** The login Worker calls this one. The other two are for `npm run operator`. */
  revokePersonCredentials(email: string, disabled: boolean): Promise<void>;
  /** `person` is an email address or a tenant id. */
  mailPoints(person: string, time: string): Promise<MailPointsAnswer>;
  restoreMail(person: string, bookmark: string): Promise<MailRestore>;
}
