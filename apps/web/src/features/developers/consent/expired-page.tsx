import { Trans } from "@lingui/react/macro";
import { Link } from "react-router";
import { AuthFrame } from "../../../auth/auth-frame";

// Where an app lands when its registration was removed or never existed. The address carries nothing about the
// request, so nothing a stranger sent can appear here.
export function ExpiredRegistrationPage() {
  return (
    <AuthFrame title={<Trans id="oauth.expired.title">This app's link to Shoutory has expired</Trans>}>
      <p>
        <Trans id="oauth.expired.meaning">
          Nothing was shared. In the app, remove Shoutory and add it again.
        </Trans>
      </p>
      <Link
        to="/account/connected-apps"
        className="min-h-6 pointer-coarse:min-h-11 self-start text-link underline"
      >
        <Trans id="oauth.expired.connected_apps">See the apps connected to your account</Trans>
      </Link>
    </AuthFrame>
  );
}
