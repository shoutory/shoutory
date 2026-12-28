import { plural } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { formatDate, formatNumber } from "../i18n/i18n";
import { DirText } from "../ui/dir-text";
import { useFormatPrefs } from "../ui/localized";

const DAY_MS = 86_400_000;
const midnight = (day: string) => Date.parse(`${day}T00:00:00Z`);

/** How long a network's API version has left, counted in whole UTC days from the day `now` falls on. */
export function VersionEnds({ endsOn, now }: { endsOn: string; now: Date }) {
  const { t } = useLingui();
  const prefs = useFormatPrefs();
  const days = (midnight(endsOn) - midnight(now.toISOString().slice(0, 10))) / DAY_MS;
  if (days < 0) {
    const date = <DirText>{formatDate(new Date(midnight(endsOn)), prefs, "UTC")}</DirText>;
    return <Trans id="admin.api_version.expired">Version expired on {date}</Trans>;
  }
  const shown = formatNumber(days, prefs);
  return t({
    id: "admin.api_version.days",
    message: plural(days, {
      0: "Version expires today",
      one: `Version expires in ${shown} day`,
      other: `Version expires in ${shown} days`,
    }),
  });
}
