import { mountApp } from "@remit/web-client/shell";
import { accessAuthProvider, dropRenewalMarker } from "./access-auth";
import { securitySlot } from "./security-slot";

dropRenewalMarker();
mountApp({
  authProvider: accessAuthProvider,
  offline: { sessionUrl: "/api/session" },
  settingsSlots: [securitySlot],
});
