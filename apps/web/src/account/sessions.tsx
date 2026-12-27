import { Trans, useLingui } from "@lingui/react/macro";
import { useState } from "react";
import { z } from "zod";
import { shellCopy } from "../auth/auth-copy";
import { useAction } from "../auth/auth-frame";
import { request } from "../http/client";
import { Button } from "../ui/button";
import { DirText } from "../ui/dir-text";
import { ErrorPanel } from "../ui/error-panel";
import { LoadingStatus } from "../ui/loading-status";
import { LocalizedDateTime } from "../ui/localized";
import { deviceOf } from "./device-name";
import { StepHeading } from "./recovery-codes";
import { useLoad } from "./use-load";

const devices = z.array(
  z.object({
    id: z.string(),
    createdAt: z.string(),
    userAgent: z.string().nullable(),
    current: z.boolean(),
  }),
);
type Device = z.infer<typeof devices>[number];
const revoked = z.object({ revoked: z.boolean() });
const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;

function EndSession({ id, onEnded }: { id: string; onEnded: () => void }) {
  const end = useAction(async () => {
    await request(revoked, "/api/auth/sessions/revoke", { method: "POST", body: { id } });
    onEnded();
  });
  return (
    <>
      <Button onPress={() => void end.run()} busy={end.pending} aria-disabled={end.pending || !end.online}>
        <Trans id="account.security.end_session">End session</Trans>
      </Button>
      {end.failure ? (
        <ErrorPanel focusOnMount error={end.failure} {...shellCopy("link", end.failure)} />
      ) : null}
    </>
  );
}

// The browser on its system; a string that names neither is shown as it came, so two such devices still differ.
function DeviceName({ userAgent }: { userAgent: string | null }) {
  if (!userAgent) return <Trans id="account.security.unknown_device">Unknown device</Trans>;
  const { browser, system } = deviceOf(userAgent);
  if (browser && system) {
    return (
      <Trans id="account.security.browser_on_system">
        <DirText dir="ltr">{browser}</DirText> on <DirText dir="ltr">{system}</DirText>
      </Trans>
    );
  }
  return <DirText dir="ltr">{browser ?? userAgent}</DirText>;
}

function DeviceRow({ device, onEnded }: { device: Device; onEnded: () => void }) {
  return (
    <tr>
      <td className="py-2 pe-5">
        <div className="min-w-40 max-w-80 break-words">
          {device.current ? (
            <strong>
              <Trans id="account.security.this_device">This device</Trans>
            </strong>
          ) : null}{" "}
          <DeviceName userAgent={device.userAgent} />
        </div>
      </td>
      <td className="py-2 pe-5 whitespace-nowrap">
        <LocalizedDateTime value={new Date(device.createdAt)} timeZone={zone} />
      </td>
      <td className="py-2">{device.current ? null : <EndSession id={device.id} onEnded={onEnded} />}</td>
    </tr>
  );
}

export function Sessions() {
  const { t } = useLingui();
  const { state, replace, reload } = useLoad(devices, "/api/auth/sessions");
  // A removed row or a cleared list takes focus to the heading, so the change is announced and focus is not lost.
  const [moved, setMoved] = useState(0);
  const show = (next: Device[]) => {
    replace(next);
    setMoved((now) => now + 1);
  };
  const others = useAction(async () => {
    await request(revoked, "/api/auth/sessions/revoke-others", { method: "POST", body: {} });
    if (state.status === "done") show(state.data.filter((device) => device.current));
  });
  return (
    <section className="flex flex-col gap-3">
      <StepHeading focus={moved > 0} refocus={moved}>
        <Trans id="account.security.devices">Signed-in devices</Trans>
      </StepHeading>
      {state.status === "loading" ? (
        <LoadingStatus shape="rows" label={<Trans id="system.loading">Loading</Trans>} retry={reload} />
      ) : null}
      {state.status === "failed" ? (
        <ErrorPanel focusOnMount error={state.error} onRetry={reload} {...shellCopy("link", state.error)} />
      ) : null}
      {state.status === "done" ? (
        <>
          <div className="relative overflow-x-auto" data-testid="sessions-scroll">
            <table
              aria-label={t({ id: "account.security.devices", message: "Signed-in devices" })}
              className="w-full text-start"
            >
              <thead>
                <tr>
                  <th className="pe-5 text-start">
                    <Trans id="account.security.device">Device</Trans>
                  </th>
                  <th className="pe-5 text-start">
                    <Trans id="account.security.signed_in">Signed in</Trans>
                  </th>
                  <th className="sr-only">
                    <Trans id="account.security.action">Action</Trans>
                  </th>
                </tr>
              </thead>
              <tbody>
                {state.data.map((device) => (
                  <DeviceRow
                    key={device.id}
                    device={device}
                    onEnded={() => show(state.data.filter((other) => other.id !== device.id))}
                  />
                ))}
              </tbody>
            </table>
          </div>
          {state.data.some((device) => !device.current) ? (
            <div className="flex flex-col items-start gap-2">
              <p>
                <Trans id="account.security.end_others_note">
                  Signing out other devices also forgets other browsers: the next sign-in there counts as new.
                </Trans>
              </p>
              <Button onPress={() => void others.run()} busy={others.pending} aria-disabled={others.pending}>
                <Trans id="account.security.end_others">Sign out other devices</Trans>
              </Button>
            </div>
          ) : null}
          {others.failure ? (
            <ErrorPanel focusOnMount error={others.failure} {...shellCopy("link", others.failure)} />
          ) : null}
        </>
      ) : null}
    </section>
  );
}
