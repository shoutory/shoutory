import { Trans, useLingui } from "@lingui/react/macro";
import type { ReviewerSteps } from "@shoutory/core/approval/view-model";
import { Checkbox } from "react-aria-components";
import { formatNumber } from "../../i18n/i18n";
import { Box } from "../../ui/box";
import { DirText } from "../../ui/dir-text";
import { useFormatPrefs } from "../../ui/localized";

/** Who will review the post, step by step. */
export function Reviewers({ steps, id }: { steps: ReviewerSteps | undefined; id?: string }) {
  const { t } = useLingui();
  const prefs = useFormatPrefs();
  if (!steps) return null;
  const who = (step: ReviewerSteps[number]) => {
    if (step.kind === "portal") {
      return t({ id: "composer.reviewers.portal", message: "The client, in the review portal" });
    }
    if (step.kind === "role") return step.role_label ?? "";
    // The server leaves the caller's own name out, since they do not review their own request.
    if (step.names.length > 0) return step.names.join(", ");
    return t({ id: "composer.reviewers.nobody_else", message: "Nobody else is named on this step." });
  };
  const needed = (count: number) =>
    t({ id: "composer.reviewers.needed", message: `${formatNumber(count, prefs)} approvals needed` });
  return (
    <div id={id} data-testid="approval-reviewers" className="flex flex-col gap-1 text-sm">
      <p>
        <Trans id="composer.reviewers.title">This post will be reviewed by</Trans>
      </p>
      <ol className="flex flex-col gap-1">
        {steps.map((step) => (
          <li key={step.step_no}>
            {t({ id: "composer.reviewers.step", message: `Step ${formatNumber(step.step_no, prefs)}` })}
            {": "}
            <DirText>{who(step)}</DirText>
            {step.min_approvals > 1 ? ` (${needed(step.min_approvals)})` : ""}
          </li>
        ))}
      </ol>
    </div>
  );
}

/** "Send for approval", unchecked until the person ticks it. `describedBy` names the list of reviewers, when shown. */
export function AskBox({
  checked,
  onChange,
  describedBy,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  describedBy: string | undefined;
}) {
  return (
    <Checkbox
      data-testid="approval-ask"
      isSelected={checked}
      onChange={onChange}
      {...(describedBy === undefined ? {} : { "aria-describedby": describedBy })}
      className="group flex min-h-6 pointer-coarse:min-h-11 items-center gap-3 outline-none"
    >
      <Box />
      <Trans id="composer.ask.label">Send for approval</Trans>
    </Checkbox>
  );
}
