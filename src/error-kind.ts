import { HostRefusedError } from "@remit/data-ports/errors";
import { DrizzleQueryError } from "drizzle-orm";
import { ZodError } from "zod";

export type ErrorKind =
  | "quota"
  | "validation"
  | "auth"
  | "notFound"
  | "conflict"
  | "notImplemented"
  | "imap"
  | "smtp"
  | "storage"
  | "credential"
  | "interrupted"
  | "client"
  | "otherRelease"
  | "earlierChange"
  | "unknown";

export type HostPort = "oauth";

export class NotComposedError extends Error {
  readonly port: HostPort;

  constructor(port: HostPort, reason: string) {
    super(`the ${port} port is not composed on this host: ${reason}`);
    this.name = "NotComposedError";
    this.port = port;
  }
}

export class OtherReleaseError extends Error {
  constructor() {
    super("the tenant object still runs a release this job does not fit");
    this.name = "OtherReleaseError";
  }
}

/** The next page of a bulk change came while changes of the page before it still wait. */
export class EarlierChangesWaitError extends Error {
  constructor() {
    super("changes of this account still wait for the mail server");
    this.name = "EarlierChangesWaitError";
  }
}

/** The mail database went back to an earlier point after this job began. */
export class PutBackError extends Error {
  constructor() {
    super("the mail database was put back while this job ran");
    this.name = "PutBackError";
  }
}

const CODE_KINDS: Readonly<Record<string, ErrorKind>> = {
  ValidationError: "validation",
  Unauthorized: "auth",
  NotFound: "notFound",
  MethodNotAllowed: "client",
  RateLimited: "client",
  NotImplemented: "notImplemented",
  request_refused: "quota",
};

const MESSAGE_KINDS: readonly (readonly [RegExp, ErrorKind])[] = [
  [/^EarlierChangeError/, "earlierChange"],
  [
    /exceeded allowed|exceeded maximum|exceeded .*limit|quota|too many (?:requests|subrequests)|rate limit|overloaded|concurrent request rate|SQLITE_FULL|disk is full/i,
    "quota",
  ],
  [/smtp/i, "smtp"],
  [/imap|mailbox lock|command failed|authenticationfailed|connection not available/i, "imap"],
  [/D1_|SQLITE|durable object|storage|R2|object .* not found/i, "storage"],
  [/decrypt|credential/i, "credential"],
];

export const errorKindOfCode = (status: number, code: string): ErrorKind => {
  const known = CODE_KINDS[code];
  if (known !== undefined) return known;
  if (status === 409) return "conflict";
  return status < 500 ? "client" : "unknown";
};

const driverErrorOf = (error: unknown): unknown =>
  error instanceof DrizzleQueryError && error.cause !== undefined ? error.cause : error;

// Several things failed and each error says which one, with the reason as its cause.
const faultsOf = (error: unknown): readonly unknown[] =>
  error instanceof AggregateError ? error.errors : [];

export const errorKindOf = (thrown: unknown): ErrorKind => {
  const [fault] = faultsOf(thrown);
  if (fault !== undefined)
    return errorKindOf(fault instanceof Error ? (fault.cause ?? fault) : fault);
  const error = driverErrorOf(thrown);
  if (error instanceof ZodError) return "validation";
  if (error instanceof HostRefusedError) return "quota";
  if (error instanceof OtherReleaseError) return "otherRelease";
  if (error instanceof PutBackError) return "interrupted";
  if (error instanceof EarlierChangesWaitError) return "earlierChange";
  // What `AbortSignal.timeout` ends a call with.
  if (error instanceof DOMException && error.name === "TimeoutError") return "interrupted";
  if (error instanceof NotComposedError) return "notImplemented";
  const text = error instanceof Error ? `${error.name} ${error.message}` : String(error);
  return MESSAGE_KINDS.find(([pattern]) => pattern.test(text))?.[1] ?? "unknown";
};

export const messageOf = (thrown: unknown): string => {
  const error = driverErrorOf(thrown);
  const text = error instanceof Error ? error.message : String(error);
  return [text, ...faultsOf(error).map(messageOf)].join("; ");
};

export const quotaRefusal = (reason: string): string =>
  `This account hit a Cloudflare storage or request limit; try again later. ${reason}`;

export const refuseQuota = (error: unknown): never => {
  if (error instanceof HostRefusedError) throw error;
  if (errorKindOf(error) === "quota")
    throw new HostRefusedError(quotaRefusal(messageOf(error)), error);
  throw error;
};
