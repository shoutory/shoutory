import { Trans, useLingui } from "@lingui/react/macro";
import { useRouteLoaderData } from "react-router";
import { readZone } from "../../../account/prefs";
import { SESSION_ROUTE_ID, type Session } from "../../../session/session";
import { DirText } from "../../../ui/dir-text";
import { LocalizedDateTime } from "../../../ui/localized";
import { scopeWords } from "../consent/consent-data";
import { DELETE_SCOPE, type LoginRequest, shownCode } from "./device-data";

function Account() {
  const user = useRouteLoaderData<Session>(SESSION_ROUTE_ID)?.user;
  if (!user) return null;
  const { name, email } = user;
  return (
    <p className="break-words" data-testid="device-account">
      <Trans id="device.account">
        Signed in as <DirText>{name}</DirText> (<DirText dir="ltr">{email}</DirText>)
      </Trans>
    </p>
  );
}

function Asked({ at, address }: { at: string; address: string | null }) {
  return (
    <div className="flex flex-col gap-1 text-sm break-words text-text-muted" data-testid="device-request">
      <p>
        <Trans id="device.asked_at">Asked at</Trans>{" "}
        <LocalizedDateTime value={new Date(at)} timeZone={readZone()} />
      </p>
      <p>
        {address === null ? (
          <Trans id="device.address_unknown">The address it came from is not known.</Trans>
        ) : (
          <Trans id="device.address">
            From the address <DirText dir="ltr">{address}</DirText>
          </Trans>
        )}
      </p>
    </div>
  );
}

function Code({ typed }: { typed: string }) {
  return (
    <div className="flex flex-col gap-1">
      <p
        dir="ltr"
        data-testid="device-user-code"
        className="rounded-md bg-surface-2 py-3 text-center font-mono text-2xl tracking-widest"
      >
        {shownCode(typed)}
      </p>
      <p className="text-sm">
        <Trans id="device.check_code">Check that it matches the code in your terminal.</Trans>
      </p>
    </div>
  );
}

function Scopes({ scopes }: { scopes: readonly string[] }) {
  const { i18n } = useLingui();
  const worded = (code: string) => {
    const words = scopeWords(code);
    return typeof words === "string" ? words : i18n._(words);
  };
  return (
    <section className="flex flex-col gap-2">
      <h2 className="text-md font-medium">
        <Trans id="oauth.consent.can_do">What it will be able to do</Trans>
      </h2>
      <ul className="list-disc ps-5" data-testid="device-scopes">
        {scopes.map((code) => {
          const words = worded(code);
          return (
            <li key={code}>
              {code === DELETE_SCOPE ? (
                <strong className="text-danger">
                  <Trans id="device.delete_marked">{words}, published ones included</Trans>
                </strong>
              ) : (
                words
              )}
            </li>
          );
        })}
      </ul>
      {scopes.includes(DELETE_SCOPE) ? (
        <p className="text-sm text-text-muted" data-testid="device-delete-note">
          <Trans id="device.delete_step_up">
            Because it asks to delete posts, you may be asked to confirm your password when you approve.
          </Trans>
        </p>
      ) : null}
    </section>
  );
}

/** Who asks, from where and for what, so the person can tell their own command from somebody else's. */
export function RequestDetails({ request, typed }: { request: LoginRequest; typed: string }) {
  return (
    <>
      <p className="text-md font-medium break-words" data-testid="device-app">
        <DirText>{request.app_name}</DirText>
      </p>
      <Account />
      <Asked at={request.requested_at} address={request.address} />
      <Code typed={typed} />
      <Scopes scopes={request.scopes} />
    </>
  );
}
