import { msg } from "@lingui/core/macro";
import { useLingui } from "@lingui/react";
import { browserKnowsZone } from "./known-zone";

export const UNKNOWN_ZONE = msg({
  id: "zones.unknown",
  message:
    "Your browser does not know this time zone, so a time cannot be set in it here. Update the browser, or choose another zone.",
});

/** Why no time can be set here; nothing for a zone this browser knows. */
export function UnknownZoneNote({ zone }: { zone: string }) {
  const { i18n } = useLingui();
  if (browserKnowsZone(zone)) return null;
  return (
    <p data-testid="zone-unknown" className="text-sm text-text-muted">
      {i18n._(UNKNOWN_ZONE)}
    </p>
  );
}
