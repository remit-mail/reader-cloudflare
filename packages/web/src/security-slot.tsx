import { Button, ButtonLink } from "@remit/ui";
import { ShieldCheck } from "@remit/ui/icons";
import { useAuthProvider } from "@remit/web-client/auth/provider";
import type { SettingsSlot } from "@remit/web-client/shell";
import { SECURITY_URL } from "./access-auth";

const SecuritySettings = () => {
  const { Account } = useAuthProvider();
  return (
    <div className="flex flex-col items-start gap-3">
      <ButtonLink href={SECURITY_URL}>Manage two-factor authentication and passkeys</ButtonLink>
      <Account>
        {({ signOut }) => (
          <Button variant="secondary" onClick={() => void signOut()}>
            Sign out
          </Button>
        )}
      </Account>
    </div>
  );
};

export const securitySlot: SettingsSlot = {
  id: "security",
  label: "Security",
  icon: <ShieldCheck className="size-4" aria-hidden />,
  Component: SecuritySettings,
  help: (
    <>
      Two-factor authentication asks for a code from an authenticator app after your password, so a
      stolen password alone cannot sign in. A passkey signs you in with your device's fingerprint,
      face or screen lock instead of a password.
    </>
  ),
};
