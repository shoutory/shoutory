import { Trans } from "@lingui/react/macro";
import { isolate } from "../../../ui/dir-text";
import { dollarsOf, type Usage } from "./usage-data";
import { useMoney, useProviderName } from "./words";

function Estimate({ usage }: { usage: Usage }) {
  const nameOf = useProviderName();
  if (usage.provider === null)
    return (
      <Trans id="ai.usage.estimate_no_key">
        These figures are estimates. Your provider decides what you pay.
      </Trans>
    );
  const name = nameOf(usage.provider, usage.base_url);
  return <Trans id="ai.usage.estimate">These figures are estimates. {name} decides what you pay.</Trans>;
}

/** Today against the limit, and what the figure is worth. */
export function Figures({ usage }: { usage: Usage }) {
  const money = useMoney();
  const spent = money(dollarsOf(usage.used_credits));
  const cap = money(dollarsOf(usage.daily_credit_cap));
  const zone = isolate(usage.zone);
  const atCap = usage.used_credits >= usage.daily_credit_cap;
  return (
    <div className="flex flex-col gap-2" data-testid="ai-usage-figures">
      <p className="text-md font-medium">
        <Trans id="ai.usage.today">
          About {spent} of {cap} used today
        </Trans>
      </p>
      <meter
        className="h-2 w-full max-w-xs"
        min={0}
        max={usage.daily_credit_cap}
        value={Math.min(usage.used_credits, usage.daily_credit_cap)}
        aria-hidden="true"
      />
      {atCap ? (
        <p data-testid="ai-at-cap">
          <Trans id="ai.usage.at_cap">
            Today's limit is used up. AI features start again tomorrow, or raise the limit.
          </Trans>
        </p>
      ) : null}
      <div className="flex flex-col gap-1 text-sm text-text-muted">
        <p>
          <Estimate usage={usage} />
        </p>
        <p>
          <Trans id="ai.usage.cut_off">A call that is cut off counts in full.</Trans>
        </p>
        <p>
          <Trans id="ai.usage.day_zone">The day starts at midnight, {zone} time.</Trans>
        </p>
      </div>
    </div>
  );
}
