export interface LoginOperatorService {
  isDisabled(email: string): Promise<boolean>;
  isOperator(email: string): Promise<boolean>;
  /** Deletes everything this person signs in with. Somebody without a sign-in is fine. */
  deletePerson(email: string): Promise<void>;
}
