export const API_ROOT = "/api";

export const CALENDAR_FEED_ROOT = `${API_ROOT}/feeds/calendar/`;

/** On dev, a calendar that answers until the moment in its address and hangs from then on. */
export const HANGING_FEED_ROOT = `${CALENDAR_FEED_ROOT}hangs-from-`;

/** Where a provider sends the browser back to after a sign-in. */
export const oauthCallbackPath = (providerKey: string): string =>
  `${API_ROOT}/accounts/oauth/${providerKey}/callback`;

/** Where a provider reports that a calendar changed. */
export const calendarReportPath = (providerKey: string): string =>
  `${API_ROOT}/calendar-notifications/${providerKey}`;

export const LOGIN_MAIL_PATH = `${API_ROOT}/dev/login-mail`;

export const MAIL_POINTS_PATH = `${API_ROOT}/dev/mail-points`;

export const MAIL_RESTORE_PATH = `${API_ROOT}/dev/mail-restore`;

export const REMOVED_MAILBOX_COUNT_PATH = `${API_ROOT}/dev/removed-mailbox-count`;

export const LARGE_MAIL_CHECK_PATH = `${API_ROOT}/dev/large-mail-check`;

export const MADE_UP_MAILS_PATH = `${API_ROOT}/dev/made-up-mails`;

export const CLIENT_ERROR_PATH = `${API_ROOT}/client-errors`;
