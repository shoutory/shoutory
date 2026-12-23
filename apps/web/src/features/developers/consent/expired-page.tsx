import { Trans } from "@lingui/react/macro";
import { Link } from "react-router";
import { AuthFrame } from "../../../auth/auth-frame";

// Where a sign-in ends when no app can safely be sent an answer. Nothing from the address is shown.
export function UnusableAppPage() {
  return (
    <AuthFrame title={<Trans id="oauth.error.title">This app could not sign in</Trans>}>
      <p>
        <Trans id="oauth.error.meaning">Nothing was shared. Go back to the app and try again.</Trans>
      </p>
    </AuthFrame>
  );
}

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
      <a
        href="https://github.com/shoutory/shoutory/blob/main/docs/developers/mcp.md#when-an-apps-link-has-expired"
        className="min-h-6 pointer-coarse:min-h-11 self-start text-link underline"
      >
        <Trans id="oauth.expired.help">How to add the app again</Trans>
      </a>
      <Link
        to="/account/connected-apps"
        className="min-h-6 pointer-coarse:min-h-11 self-start text-link underline"
      >
        <Trans id="oauth.expired.connected_apps">See the apps connected to your account</Trans>
      </Link>
    </AuthFrame>
  );
}
