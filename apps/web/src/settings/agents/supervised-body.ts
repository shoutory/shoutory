import { plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { formatNumber } from "../../i18n/i18n";
import { useFormatPrefs } from "../../ui/localized";

/** What a supervised agent or app may do, said the same way wherever its limit is shown. */
export function useSupervisedBody(cap: number): string {
  const { t } = useLingui();
  const shown = formatNumber(cap, useFormatPrefs());
  return t({
    id: "agents.policy.supervised.body",
    message: plural(cap, {
      one: `It can create drafts and schedule posts, but nothing is published until a person approves it. Up to ${shown} post a day.`,
      other: `It can create drafts and schedule posts, but nothing is published until a person approves it. Up to ${shown} posts a day.`,
    }),
  });
}
