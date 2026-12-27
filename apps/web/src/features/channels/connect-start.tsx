import { Trans } from "@lingui/react/macro";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { z } from "zod";
import { ApiError, httpsAddress, request, uuidv7 } from "../../http/client";
import { reasonText } from "../../i18n/reason-words";
import { useSignIn } from "../../session/use-sign-in";
import { Button } from "../../ui/button";

// The reasons the server gives for a server address a person typed.
const HOST_REASONS = [
  "host_invalid",
  "account_not_found",
  "instance_unsupported",
  "address_not_allowed",
  "instance_refused",
  "instance_rate_limited",
  "instance_unreachable",
] as const;
type HostReason = (typeof HOST_REASONS)[number];
export type StartFailure = "forbidden" | "not_found" | "rate_limited" | "unavailable" | "server" | HostReason;
const answerSchema = z.object({ authorize_url: z.string() });

const START_WORDS: Partial<Record<StartFailure, ReactNode>> = {
  forbidden: (
    <Trans id="connect.start.forbidden">
      You cannot connect channels in this workspace. Ask an owner or admin of this workspace.
    </Trans>
  ),
  not_found: (
    <Trans id="connect.start.not_found">
      This platform or channel is no longer available here. Close this and open the channels again.
    </Trans>
  ),
  rate_limited: (
    <Trans id="connect.start.rate_limited">
      Too many connection attempts. Wait a few minutes, then start again.
    </Trans>
  ),
  unavailable: (
    <Trans id="connect.start.unavailable">
      We could not start the connection. Nothing was changed. Try again.
    </Trans>
  ),
  server: (
    <Trans id="connect.start.server">
      Something went wrong on our side. Nothing was changed. Try again later.
    </Trans>
  ),
  // The catalogue asks for any public address; here the install itself refuses the one typed.
  address_not_allowed: (
    <Trans id="connect.start.address_not_allowed">
      This Shoutory install does not connect to that address. Ask the person who runs it.
    </Trans>
  ),
};

export function StartError({ failure, testId }: { failure: StartFailure; testId: string }) {
  return (
    <p data-testid={testId} data-reason={failure} role="alert" className="text-sm">
      {START_WORDS[failure] ?? reasonText(failure)}
    </p>
  );
}

const isHostReason = (reason: unknown): reason is HostReason => HOST_REASONS.some((one) => one === reason);

export function failureOf(error: ApiError): StartFailure {
  const reason = error.details?.reason;
  if (isHostReason(reason)) return reason;
  if (error.state === "forbidden") return "forbidden";
  if (error.state === "not_found") return "not_found";
  if (error.status === 429) return "rate_limited";
  return error.state === "maintenance" ? "unavailable" : "server";
}

export function Reconnect(props: { ws: string; providerId: string; channelId: string; nameId: string }) {
  const { start, busy, failure } = useStart(props.ws);
  return (
    <>
      <Button
        data-testid="card-reconnect"
        aria-describedby={props.nameId}
        busy={busy}
        onPress={() => start(props.providerId, { channel_id: props.channelId })}
      >
        <Trans id="channels.hub.reconnect">Reconnect</Trans>
      </Button>
      {failure === null ? null : <StartError failure={failure} testId="card-reconnect-error" />}
    </>
  );
}

type StartBody = { channel_id?: string; instance_host?: string; login_hint?: string };

export function useStart(ws: string) {
  const [failure, setFailure] = useState<StartFailure | null>(null);
  const [busy, setBusy] = useState(false);
  const pressed = useRef(false);
  const live = useRef(true);
  const expired = useSignIn();

  // Stable, so the pageshow listener (the back button restores the page) is subscribed once.
  const release = useCallback(() => {
    pressed.current = false;
    setBusy(false);
  }, []);

  useEffect(() => {
    live.current = true;
    window.addEventListener("pageshow", release);
    return () => {
      live.current = false;
      window.removeEventListener("pageshow", release);
    };
  }, [release]);

  const follow = (address: string) => {
    const safe = httpsAddress(address);
    if (safe === null) {
      release();
      setFailure("server");
    } else {
      window.location.assign(safe);
    }
  };
  const refused = (error: unknown) => {
    if (!(error instanceof ApiError)) {
      release();
      throw error;
    }
    if (!live.current) return;
    release();
    if (error.state === "session_expired") expired();
    else setFailure(failureOf(error));
  };
  const start = (providerId: string, body: StartBody = {}): boolean => {
    if (pressed.current) return false;
    pressed.current = true;
    setBusy(true);
    setFailure(null);
    request(answerSchema, `/api/v1/workspaces/${ws}/connect/${providerId}/start`, {
      method: "POST",
      body,
      idempotencyKey: uuidv7(),
    }).then((answer) => live.current && follow(answer.authorize_url), refused);
    return true;
  };
  const clear = () => setFailure(null);
  return { start, busy, failure, clear };
}
