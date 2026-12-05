import { mountApp } from "@remit/web-client/shell";
import {
  accessAuthProvider,
  dropRenewalMarker,
  PEOPLE_URL,
  renewOnce,
  SESSION_URL,
  sendExpiryReportOnceVerified,
  takeExpiryReport,
} from "./access-auth";
import { securitySlot } from "./security-slot";

takeExpiryReport();
dropRenewalMarker();
mountApp({
  authProvider: accessAuthProvider,
  offline: {
    sessionUrl: SESSION_URL,
    reauthenticate: accessAuthProvider.reauthenticate,
    renewSession: renewOnce,
  },
  peopleDestinationUrl: PEOPLE_URL,
  settingsSlots: [securitySlot],
});
sendExpiryReportOnceVerified();
