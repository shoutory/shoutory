import { msg } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { DirText } from "../../../ui/dir-text";
import type { Outcome } from "./webhooks-data";

const CLASSES = {
  delivered: msg({ id: "webhooks.test.delivered", message: "Delivered" }),
  redirect: msg({ id: "webhooks.test.redirect", message: "Redirect, not followed" }),
  client_error: msg({ id: "webhooks.test.client_error", message: "Refused by the receiver (4xx)" }),
  server_error: msg({ id: "webhooks.test.server_error", message: "The receiver had an error (5xx)" }),
  timeout: msg({ id: "webhooks.test.timeout", message: "No answer in time (timeout)" }),
  tls: msg({ id: "webhooks.test.tls", message: "The secure connection failed (TLS)" }),
  dns: msg({ id: "webhooks.test.dns", message: "The host name could not be resolved (DNS)" }),
  refused: msg({ id: "webhooks.test.refused", message: "Connection refused" }),
  blocked: msg({ id: "webhooks.test.blocked", message: "Blocked: this address is not allowed" }),
  too_large: msg({ id: "webhooks.test.too_large", message: "The answer was too large" }),
  unreachable: msg({ id: "webhooks.test.unreachable", message: "The receiver could not be reached" }),
} as const;

/** What the one attempt did: the class, the real status code and at most a short piece of the answer. */
export function TestOutcome({ outcome }: { outcome: Outcome }) {
  const { i18n } = useLingui();
  const words = CLASSES[outcome.class as keyof typeof CLASSES] ?? CLASSES.unreachable;
  const host = outcome.location_host;
  return (
    <div className="flex flex-col gap-1 text-sm" data-testid="webhook-outcome" data-class={outcome.class}>
      <p className="font-medium">
        {i18n._(words)}
        {outcome.status === undefined ? null : (
          <>
            {" "}
            <DirText dir="ltr">{outcome.status}</DirText>
          </>
        )}
      </p>
      {host === undefined ? null : (
        <p>
          <Trans id="webhooks.test.redirect_host">
            It points to <DirText dir="ltr">{host}</DirText>.
          </Trans>
        </p>
      )}
      {outcome.excerpt === "" ? null : (
        <code dir="ltr" className="block break-all rounded-md bg-surface-muted p-3">
          {outcome.excerpt}
        </code>
      )}
    </div>
  );
}
