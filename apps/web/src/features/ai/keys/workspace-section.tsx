import { Trans, useLingui } from "@lingui/react/macro";
import { useEffect, useRef } from "react";
import { useLocation } from "react-router";
import { useLoad } from "../../../account/use-load";
import type { Workspace } from "../../../shell/shell-data";
import { Listed } from "../../../ui/change-actions";
import { isolate } from "../../../ui/dir-text";
import { KeyList } from "./key-list";
import { vendorOf, workspaceKeysPath, workspaceViewSchema } from "./keys-data";

// Of an organization key a workspace learns its provider and nothing else.
function OrganizationServes({ providers }: { providers: readonly string[] }) {
  const { t } = useLingui();
  const line = (provider: string) => {
    if (provider === "openai_compatible")
      return t({
        id: "ai.keys.org_serves_server",
        message: "An organization key for an OpenAI-compatible server serves this workspace",
      });
    const name = isolate(vendorOf(provider)?.name ?? provider);
    return t({ id: "ai.keys.org_serves", message: `An organization key for ${name} serves this workspace` });
  };
  return providers.map((provider) => (
    <p key={provider} data-testid="ai-org-serves">
      {line(provider)}
    </p>
  ));
}

function Keys({ workspace, changed }: { workspace: Workspace; changed: () => void }) {
  const base = workspaceKeysPath(workspace.id);
  const { state, reload, refresh } = useLoad(workspaceViewSchema, base);
  return (
    <>
      {/* The list draws the heading with its button; until there is a list the section still says what it is. */}
      {state.status === "done" ? null : <Heading />}
      <Listed state={state} reload={reload} shape="table" reserve="min-h-40">
        {(view) => (
          <KeyList
            base={base}
            title={<Trans id="ai.keys.title">AI keys</Trans>}
            notice={<OrganizationServes providers={view.organization_providers} />}
            empty={
              <Trans id="ai.keys.empty">
                No AI keys yet. Add your provider key to use AI features in this workspace.
              </Trans>
            }
            keys={view.keys}
            servers={view.servers}
            refresh={() => {
              void refresh();
              changed();
            }}
            onTested={changed}
          />
        )}
      </Listed>
    </>
  );
}

const Heading = () => (
  <h2 className="font-heading text-xl">
    <Trans id="ai.keys.title">AI keys</Trans>
  </h2>
);

/** The "AI keys" part of the workspace's agent settings, for whoever holds settings.manage. */
export function AiKeysSection({ workspace, changed }: { workspace: Workspace; changed: () => void }) {
  // A notice links to this part of the page, which the router does not move to by itself.
  const asked = useLocation().hash === "#ai-keys";
  const section = useRef<HTMLElement>(null);
  useEffect(() => {
    if (asked) section.current?.focus();
  }, [asked]);
  if (workspace.permissions.includes("settings.manage"))
    return (
      // The usage section links here, so the section can take the focus.
      <section ref={section} className="flex flex-col gap-3" data-testid="ai-keys" id="ai-keys" tabIndex={-1}>
        <Keys workspace={workspace} changed={changed} />
      </section>
    );
  return (
    <section ref={section} className="flex flex-col gap-3" data-testid="ai-keys" id="ai-keys" tabIndex={-1}>
      <Heading />
      <p>
        <Trans id="ai.keys.denied">Only people who manage settings can add or change AI keys.</Trans>
      </p>
    </section>
  );
}
