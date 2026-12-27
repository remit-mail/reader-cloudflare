import { type ErrorKind, errorKindOf } from "./error-kind";

export type UnreadableReason =
  | "this deployment has no Google client"
  | "GOOGLE_OAUTH_CLIENT_ID is not a Google client ID"
  | "GOOGLE_OAUTH_CLIENT_SECRET is not a Google client secret"
  | "the Secrets Store can't be read"
  | "the database can't be read"
  | "the stored client can't be decrypted";

/**
 * Why nobody can sign in with a provider. The log prints the own fields of an error and drops
 * its message, so these two get there. Both come from a fixed list, because what a store or a
 * decryption throws may hold a value of the client.
 */
export class UnreadableClientError extends Error {
  readonly reason: UnreadableReason;
  readonly errorKind: ErrorKind | undefined;

  constructor(reason: UnreadableReason, errorKind?: ErrorKind) {
    super(reason);
    this.reason = reason;
    this.errorKind = errorKind;
  }
}

export const readOr = async <T>(reason: UnreadableReason, read: () => Promise<T>): Promise<T> => {
  try {
    return await read();
  } catch (error) {
    throw new UnreadableClientError(reason, errorKindOf(error));
  }
};
