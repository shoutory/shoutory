import { Trans, useLingui } from "@lingui/react/macro";
import { useEffect, useState } from "react";
import { Banner } from "../ui/banner";

export function useOnline(): boolean {
  const [online, setOnline] = useState(() => navigator.onLine);
  useEffect(() => {
    const on = () => setOnline(true);
    const off = () => setOnline(false);
    window.addEventListener("online", on);
    window.addEventListener("offline", off);
    return () => {
      window.removeEventListener("online", on);
      window.removeEventListener("offline", off);
    };
  }, []);
  return online;
}

/** The props of a button that needs the server: unavailable, with the reason, while the browser is offline. */
export function useNeedsServer(): { "aria-disabled": true; reason: string } | Record<string, never> {
  const { t } = useLingui();
  const online = useOnline();
  return online
    ? {}
    : {
        "aria-disabled": true,
        reason: t({ id: "auth.offline", message: "You are offline. This needs the server." }),
      };
}

export function OfflineBanner() {
  const online = useOnline();
  // The live region is always there, empty while online, so the text is announced when it arrives; empty, it is taken
  // out of the flow, where it would leave a gap above the page's title.
  return (
    <div role="status" className="empty:sr-only">
      {online ? null : (
        <Banner tone="attention" announce={false}>
          <Trans id="shell.offline.banner">
            You are offline. Changes you make here are not saved to the server yet.
          </Trans>
        </Banner>
      )}
    </div>
  );
}
