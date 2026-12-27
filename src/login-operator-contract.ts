export interface LoginOperatorService {
  isDisabled(email: string): Promise<boolean>;
  isOperator(email: string): Promise<boolean>;
}
