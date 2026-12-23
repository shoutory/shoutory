import { Trans } from "@lingui/react/macro";
import { Link } from "react-router";
import type { ApiError } from "../http/client";

export const hasNoPassword = (error: ApiError): boolean =>
  error.code === "step_up_required" && error.details?.method === "none";

// Said wherever a confirmation is asked of someone who has no password to give. A company sign-in has none to set.
export function NoPassword({ error }: { error: ApiError }) {
  if (error.details?.reset === "sso")
    return (
      <Trans id="step_up.none.sso">
        You sign in through your company, so there is no password here to confirm with. Ask an Owner who signs
        in with a password to do this.
      </Trans>
    );
  return (
    <>
      <Trans id="step_up.none.set">You have no password yet. Set one to confirm this.</Trans>{" "}
      <Link to="/forgot" className="text-link underline">
        <Trans id="step_up.none.link">Set a password</Trans>
      </Link>
    </>
  );
}
