import { Trans } from "@lingui/react/macro";
import { Link } from "react-router";
import { z } from "zod";
import { useLoad } from "../account/use-load";
import { AdminCommand } from "../auth/admin-command";
import { useInstanceMode } from "../auth/instance-mode";
import type { ApiError } from "../http/client";

export const hasNoPassword = (error: ApiError): boolean =>
  error.code === "step_up_required" && error.details?.method === "none";

const adminAnswer = z.object({ admin: z.boolean() });

// With no mail there is no reset message, so the way to a password depends on who is asking.
function NoMailToSetOne() {
  const { state } = useLoad(adminAnswer, "/api/v1/instance/admin");
  if (state.status === "done" && state.data.admin) {
    return (
      <>
        <Trans id="step_up.none.admin">
          You have no password yet, and mail is not set up. Run this on the server with your address:
        </Trans>{" "}
        <AdminCommand forAccount />
      </>
    );
  }
  return (
    <Trans id="step_up.none.no_mail">
      You have no password yet, and mail is not set up. Ask the person who runs this server to set up mail.
    </Trans>
  );
}

function SetOne() {
  const { mail } = useInstanceMode();
  if (!mail) return <NoMailToSetOne />;
  return (
    <>
      <Trans id="step_up.none.set">You have no password yet. Set one to confirm this.</Trans>{" "}
      <Link to="/forgot" className="text-link underline">
        <Trans id="step_up.none.link">Set a password</Trans>
      </Link>
    </>
  );
}

// Said wherever a confirmation is asked of someone who has no password to give. A company sign-in has none to set.
export function NoPassword({ error }: { error: ApiError }) {
  if (error.details?.reset === "sso")
    return (
      <Trans id="step_up.none.sso">
        You sign in through your company, so there is no password here to confirm with. Ask an Owner who signs
        in with a password to do this.
      </Trans>
    );
  return <SetOne />;
}
