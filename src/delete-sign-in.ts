import type { DeleteSignIn } from "@remit/backend/serve";
import { openAppDb } from "./db/client";
import { personCredentialDeletes } from "./db/person-credentials";
import type { Env } from "./env";

/** Takes the connected apps of a person, and then what they sign in with at the login Worker. */
export const signInDeletion =
  ({ DB, LOGIN_OPERATOR }: Pick<Env, "DB" | "LOGIN_OPERATOR">): DeleteSignIn =>
  async ({ sub, email }) => {
    const db = openAppDb(DB);
    await db.batch(personCredentialDeletes(db, sub, { disabled: true }));
    await LOGIN_OPERATOR.deletePerson(email);
  };
