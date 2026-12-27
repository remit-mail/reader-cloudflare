namespace Login;

enum InviteState {
  Open: "Open",
  Redeemed: "Redeemed",
  Replaced: "Replaced",
  Revoked: "Revoked",
}

enum ResetLinkState {
  Open: "Open",
  Used: "Used",
  Replaced: "Replaced",
}

enum AdminAction {
  Invite: "Invite",
  Disable: "Disable",
  Enable: "Enable",
  ResetFactors: "ResetFactors",
  SignOutEverywhere: "SignOutEverywhere",
  RotateKeys: "RotateKeys",
  RevokeKeys: "RevokeKeys",
  RevokeInvite: "RevokeInvite",
  SetClassification: "SetClassification",
  ClearClassification: "ClearClassification",
  SetTenantClassification: "SetTenantClassification",
  ClearTenantClassification: "ClearTenantClassification",
  FindMailPoints: "FindMailPoints",
  RestoreMail: "RestoreMail",
  CountRemovedMailboxes: "CountRemovedMailboxes",
  CountUnlistedMails: "CountUnlistedMails",
  SetGoogleClient: "SetGoogleClient",
  ClearGoogleClient: "ClearGoogleClient",
}

enum StepUpMethod {
  Passkey: "Passkey",
  Totp: "Totp",
  None: "None",
}

enum AdminChallengeState {
  Open: "Open",
  Used: "Used",
  Expired: "Expired",
}

enum AuditEventKind {
  InviteIssued: "InviteIssued",
  InviteRedeemed: "InviteRedeemed",
  SignIn: "SignIn",
  SecondStepRequired: "SecondStepRequired",
  Backoff: "Backoff",
  ResetRequested: "ResetRequested",
  PasswordReset: "PasswordReset",
  FreshLinkRequested: "FreshLinkRequested",
  PasswordChanged: "PasswordChanged",
  FactorAdded: "FactorAdded",
  FactorRemoved: "FactorRemoved",
  FactorRenamed: "FactorRenamed",
  BackupCodesRegenerated: "BackupCodesRegenerated",
  SignOut: "SignOut",
  SignOutEverywhere: "SignOutEverywhere",
  TokenIssued: "TokenIssued",
  AdminStepUp: "AdminStepUp",
  AdminNoSecondFactor: "AdminNoSecondFactor",
  FactorReset: "FactorReset",
  Disabled: "Disabled",
  Enabled: "Enabled",
  KeysRotated: "KeysRotated",
  KeysRevoked: "KeysRevoked",
  InviteRevoked: "InviteRevoked",
  ClassificationSet: "ClassificationSet",
  ClassificationCleared: "ClassificationCleared",
  SettingsUpdated: "SettingsUpdated",
  PeopleRequestRefused: "PeopleRequestRefused",
  MailPointsFound: "MailPointsFound",
  MailRestored: "MailRestored",
  RemovedMailboxesCounted: "RemovedMailboxesCounted",
  UnlistedMailsCounted: "UnlistedMailsCounted",
  GoogleClientSet: "GoogleClientSet",
  GoogleClientCleared: "GoogleClientCleared",
}

enum AuditOutcome {
  Succeeded: "Succeeded",
  Refused: "Refused",
}
