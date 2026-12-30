import { Trans, useLingui } from "@lingui/react/macro";
import { useId } from "react";
import { formatNumber } from "../../../i18n/i18n";
import { useOnline } from "../../../shell/offline-banner";
import { isolate } from "../../../ui/dir-text";
import { useFormatPrefs } from "../../../ui/localized";
import { vendorOf } from "../keys/keys-data";

/** A provider as its own name, a server as its address; neither is translated. */
export function useProviderName(): (provider: string, baseUrl: string | null) => string {
  const { t } = useLingui();
  const server = t({ id: "ai.usage.server", message: "OpenAI-compatible server" });
  return (provider, baseUrl) => isolate(vendorOf(provider)?.name ?? baseUrl ?? server);
}

/** US dollars, isolated so the sign and the figure keep their order in an Arabic sentence. */
export function useMoney() {
  const prefs = useFormatPrefs();
  return (dollars: number, options?: Intl.NumberFormatOptions) =>
    isolate(formatNumber(dollars, prefs, { style: "currency", currency: "USD", ...options }));
}

/** Said by a form once its save has worked; the region is always there, so it is heard when it fills. */
export const SavedLine = ({ shown, testId }: { shown: boolean; testId: string }) => (
  <p role="status" data-testid={testId}>
    {shown ? <Trans id="account.profile.saved">Saved</Trans> : null}
  </p>
);

/** The one sentence shown while offline; each button that needs the server is described by it. */
export function useOffline() {
  const online = useOnline();
  const id = useId();
  return {
    online,
    describes: online ? {} : { "aria-disabled": true as const, "aria-describedby": id },
    line: online ? null : (
      <p id={id} className="text-sm text-text-muted">
        <Trans id="ai.usage.offline">You are offline. Nothing was changed.</Trans>
      </p>
    ),
  };
}

export type Offline = ReturnType<typeof useOffline>;
