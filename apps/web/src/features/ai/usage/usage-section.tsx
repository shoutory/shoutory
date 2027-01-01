import { Trans } from "@lingui/react/macro";
import { useLoad } from "../../../account/use-load";
import type { Workspace } from "../../../shell/shell-data";
import { Listed, useHeadingFocus } from "../../../ui/change-actions";
import { AiSwitch } from "./ai-switch";
import { ChoiceForm } from "./choice-form";
import { ChoiceStatus } from "./choice-status";
import { Figures } from "./figures";
import { LimitForm } from "./limit-form";
import { aiPath, usageSchema } from "./usage-data";
import { useOffline } from "./words";

const KeysLink = () => (
  <a className="inline-flex pointer-coarse:min-h-11 items-center self-start link-alone" href="#ai-keys">
    <Trans id="ai.keys.title">AI keys</Trans>
  </a>
);

interface Section {
  readonly workspace: Workspace;
  /** Counts the changes made to the page's keys: each one is a reason to read again. */
  readonly keyChanges: number;
}

function Settings({ workspace, keyChanges, moved }: Section & { moved: () => void }) {
  const offline = useOffline();
  const { state, reload, refresh, poll } = useLoad(usageSchema, `${aiPath(workspace.id)}/usage`, keyChanges);
  // After a write that failed, a read that fails too leaves the screen, the error and what was typed.
  const shared = { workspace: workspace.id, offline, saved: refresh, failed: poll };
  return (
    <Listed state={state} reload={reload} shape="form" reserve="min-h-96">
      {(usage) => (
        <div className="flex flex-col gap-5">
          {offline.line}
          <Figures usage={usage} />
          <div className="flex flex-col gap-3">
            {usage.providers.length > 0 ? (
              <ChoiceForm {...shared} usage={usage} keyChanges={keyChanges} />
            ) : null}
            <p data-testid="ai-choice-status">
              <ChoiceStatus usage={usage} />
            </p>
            <KeysLink />
          </div>
          <LimitForm {...shared} usage={usage} />
          <AiSwitch
            {...shared}
            moved={moved}
            enabled={usage.ai_enabled}
            owner={workspace.permissions.includes("workspace.danger")}
          />
        </div>
      )}
    </Listed>
  );
}

/** "AI usage and limits" of the workspace's agent settings, for whoever holds settings.manage. */
export function AiUsageSection({ workspace, keyChanges }: Section) {
  const heading = useHeadingFocus();
  return (
    <section className="flex flex-col gap-3" data-testid="ai-usage">
      <h2 ref={heading.ref} tabIndex={-1} className="font-heading text-xl">
        <Trans id="ai.usage.title">AI usage and limits</Trans>
      </h2>
      {workspace.permissions.includes("settings.manage") ? (
        <Settings workspace={workspace} keyChanges={keyChanges} moved={heading.move} />
      ) : (
        <p>
          <Trans id="ai.usage.denied">Only people who manage settings can see AI usage and limits.</Trans>
        </p>
      )}
    </section>
  );
}
