import { mountApp } from "@remit/web-client/shell";
import { accessAuthProvider, dropRenewalMarker, PEOPLE_URL } from "./access-auth";
import { securitySlot } from "./security-slot";

dropRenewalMarker();
mountApp({
  authProvider: accessAuthProvider,
  offline: { sessionUrl: "/api/session" },
  peopleDestinationUrl: PEOPLE_URL,
  settingsSlots: [securitySlot],
});
