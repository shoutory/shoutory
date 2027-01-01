import { Trans } from "@lingui/react/macro";
import { useState } from "react";
import { useSearchParams } from "react-router";
import { Banner } from "../ui/banner";
import { PageHead } from "../ui/page-head";
import { ChangeEmail } from "./change-email";
import { ChangePassword } from "./change-password";
import { LinkedAccounts } from "./linked-accounts";
import { Sessions } from "./sessions";
import { TwoFactorBlock } from "./two-factor-block";

export function SecurityPage() {
  // A password change ends the other sessions: the device list is keyed by this count and read again when it changes.
  const [changes, setChanges] = useState(0);
  // The provider flow ends here with `?linked=1`, and only after the server said it had linked the account.
  const [params] = useSearchParams();
  return (
    <>
      <PageHead title={<Trans id="account.security.title">Security</Trans>} />
      {params.get("linked") === "1" ? (
        <Banner tone="info">
          <Trans id="account.social.linked_notice">The provider is linked to your account.</Trans>
        </Banner>
      ) : null}
      <ChangeEmail />
      <ChangePassword onChanged={() => setChanges((now) => now + 1)} />
      <TwoFactorBlock />
      <LinkedAccounts />
      <Sessions key={changes} />
    </>
  );
}
