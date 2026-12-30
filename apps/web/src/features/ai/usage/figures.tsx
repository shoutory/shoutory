import { Trans, useLingui } from "@lingui/react/macro";
import { AI_PURPOSES, type AiPurpose } from "@shoutory/core/ai";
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

/** What today's figure went to. A part is rounded up as the total is, so the parts shown can add to a cent more. */
function ByFeature({ parts }: { parts: Usage["by_feature"] }) {
  const { t } = useLingui();
  const money = useMoney();
  // Typed by the actions there are, so that one with no name does not typecheck.
  const names: Record<AiPurpose, string> = {
    rewrite: t({ id: "ai.write.rewrite", message: "Rewrite" }),
    formal: t({ id: "ai.write.formal", message: "More formal" }),
    casual: t({ id: "ai.write.casual", message: "More casual" }),
    translate: t({ id: "ai.write.translate", message: "Translate" }),
    shorten: t({ id: "ai.write.shorten", message: "Shorten to fit" }),
    adapt: t({ id: "ai.write.adapt", message: "Fit each channel" }),
  };
  const known: readonly string[] = AI_PURPOSES;
  // A server newer than this page can report a feature it has no name for: its money is still shown.
  const features = [...AI_PURPOSES, ...Object.keys(parts).filter((one) => !known.includes(one))];
  const spent = features.flatMap((feature) => {
    const credits = parts[feature];
    if (credits === undefined) return [];
    const name = known.includes(feature) ? names[feature as AiPurpose] : isolate(feature);
    return [{ feature, name, amount: money(dollarsOf(credits)) }];
  });
  return (
    <div className="flex max-w-xs flex-col gap-1" data-testid="ai-usage-by-feature">
      <h3 className="text-sm font-medium">
        <Trans id="ai.usage.by_feature">Today by feature</Trans>
      </h3>
      {spent.length === 0 ? (
        <p className="text-sm text-text-muted">
          <Trans id="ai.usage.empty">No AI use today.</Trans>
        </p>
      ) : (
        <dl className="flex flex-col gap-1 text-sm">
          {spent.map((one) => (
            <div
              key={one.feature}
              data-testid={`ai-used-${one.feature}`}
              className="flex justify-between gap-3"
            >
              <dt>{one.name}</dt>
              <dd>{one.amount}</dd>
            </div>
          ))}
        </dl>
      )}
    </div>
  );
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
      <ByFeature parts={usage.by_feature} />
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
