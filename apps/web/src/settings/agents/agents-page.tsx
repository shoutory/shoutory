import { plural } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { ROLE_PERMISSIONS } from "@shoutory/core/authz";
import { type ReactNode, type Ref, useRef, useState } from "react";
import { Checkbox, CheckboxGroup, Label } from "react-aria-components";
import { useParams } from "react-router";
import { z } from "zod";
import { readZone } from "../../account/prefs";
import { useLoad } from "../../account/use-load";
import { useStepUp } from "../../auth/step-up";
import { AiKeysSection } from "../../features/ai/keys/workspace-section";
import { AiUsageSection } from "../../features/ai/usage/usage-section";
import { WordsSection } from "../../features/ai/words/words-section";
import { prefixOf } from "../../features/developers/api-keys/api-keys-data";
import { useOriginSplit } from "../../features/developers/app-origins";
import { request, requestPages } from "../../http/client";
import { formatDate, formatNumber } from "../../i18n/i18n";
import { NotFoundPage } from "../../pages/system-pages";
import { useShellData, type Workspace } from "../../shell/shell-data";
import { Box } from "../../ui/box";
import { Button } from "../../ui/button";
import { Card } from "../../ui/card";
import { ConfirmChange, Listed, useHeadingFocus } from "../../ui/change-actions";
import { DirText, isolate } from "../../ui/dir-text";
import { EmptyState } from "../../ui/empty-state";
import { useFirstSettled } from "../../ui/loading-status";
import { useFormatPrefs } from "../../ui/localized";
import { Switch } from "../../ui/switch";
import { TextField } from "../../ui/text-field";
import {
  KIND_NAMES,
  KINDS,
  type Kind,
  type Meter,
  meterOf,
  type Policy,
  parseCap,
  policiesPath,
  policyPath,
  policySchema,
  sameKinds,
  savedSchema,
} from "./agents-data";
import { useSupervisedBody } from "./supervised-body";

export const listSchema = z.array(policySchema);

// What each agent key and connected app may do, and how many posts it has used today. A change is shown in words
// first, then confirmed with a fresh step-up, and the screen shows it only after the server answered.
function MeterLine({ policy }: { policy: Policy }) {
  const { t } = useLingui();
  const prefs = useFormatPrefs();
  const used = formatNumber(policy.posts_used_today, prefs);
  const limit = policy.daily_post_cap;
  const cap = formatNumber(limit, prefs);
  const state: Meter = meterOf(policy);
  const words: Record<Meter, ReactNode> = {
    within: <Trans id="agents.policy.meter.within">Within the daily limit.</Trans>,
    at_cap: (
      <Trans id="agents.policy.meter.at_cap">
        The daily limit is reached. The next post waits for an Owner or an Admin to allow it.
      </Trans>
    ),
    over: (
      <Trans id="agents.policy.meter.over">
        Over the daily limit. Posts allowed by an Owner or an Admin count here too.
      </Trans>
    ),
  };
  return (
    <div className="flex flex-col gap-1" data-testid="agent-meter" data-state={state}>
      <p>
        {t({
          id: "agents.policy.meter.used",
          message: plural(limit, {
            one: `${used} of 1 post used today`,
            other: `${used} of ${cap} posts used today`,
          }),
        })}
      </p>
      {policy.daily_post_cap > 0 ? (
        <meter
          className="h-2 w-full max-w-xs"
          min={0}
          max={policy.daily_post_cap}
          value={Math.min(policy.posts_used_today, policy.daily_post_cap)}
          aria-hidden="true"
        />
      ) : null}
      <p className="text-sm text-text-muted">{words[state]}</p>
    </div>
  );
}

interface Draft {
  supervised: boolean;
  cap: string;
  kinds: string[];
}
const draftOf = (policy: Policy): Draft => ({
  supervised: policy.mode === "supervised",
  cap: String(policy.daily_post_cap),
  kinds: [...policy.allowed_kinds],
});

// What ending supervision lets the agent do: where the workspace needs approval, nothing promises it publishes directly.
function useWidenWords(policy: Policy, cap: number, kinds: readonly string[]) {
  const { t } = useLingui();
  const split = useOriginSplit();
  const agent = isolate(policy.name);
  const shown = formatNumber(cap, useFormatPrefs());
  if (!kinds.some((kind) => PUBLISHING_KINDS.has(kind)))
    return t({
      id: "agents.policy.impact.widen_writes",
      message: `What ${agent} writes no longer waits for approval. Requests already waiting stay waiting.`,
    });
  if (policy.approval_origins.length === 0)
    return t({
      id: "agents.policy.impact.widen",
      message: plural(cap, {
        one: `${agent} may publish directly again, up to 1 post a day. Requests already waiting stay waiting.`,
        other: `${agent} may publish directly again, up to ${shown} posts a day. Requests already waiting stay waiting.`,
      }),
    });
  const parts = split(policy.approval_origins);
  if (!parts)
    return t({
      id: "agents.policy.impact.widen_waits",
      message: `Posts from ${agent} go back to waiting for approval, as this workspace requires. Requests already waiting stay waiting.`,
    });
  const { held, free } = parts;
  return t({
    id: "agents.policy.impact.widen_some",
    message: plural(cap, {
      one: `Posts ${agent} sends through ${held} wait for approval first. Through ${free} it may publish directly again, up to 1 post a day. Requests already waiting stay waiting.`,
      other: `Posts ${agent} sends through ${held} wait for approval first. Through ${free} it may publish directly again, up to ${shown} posts a day. Requests already waiting stay waiting.`,
    }),
  });
}

function Impact({ policy, draft, cap }: { policy: Policy; draft: Draft; cap: number }) {
  const name = policy.name;
  const widen = useWidenWords(policy, cap, draft.kinds);
  if (draft.supervised && policy.mode !== "supervised")
    return (
      <Trans id="agents.policy.impact.narrow">
        From now on every post from <DirText>{name}</DirText> waits in Approvals until a person allows it.
        Posts already scheduled keep their time.
      </Trans>
    );
  if (!draft.supervised && policy.mode === "supervised") return widen;
  return (
    <Trans id="agents.policy.impact.other">
      The new limit and kinds apply to what <DirText>{name}</DirText> does from now on. Nothing already
      scheduled changes.
    </Trans>
  );
}

const PUBLISHING_KINDS: ReadonlySet<string> = new Set(["schedule", "publish_now"]);

function PublishingLine({ policy }: { policy: Policy }) {
  const split = useOriginSplit();
  if (!policy.allowed_kinds.some((kind) => PUBLISHING_KINDS.has(kind)))
    return <Trans id="agents.policy.unpublishing.title">This agent does not publish</Trans>;
  if (policy.approval_origins.length === 0)
    return (
      <Trans id="agents.policy.bounded.title">This agent publishes directly, within its daily limit</Trans>
    );
  const parts = split(policy.approval_origins);
  if (!parts)
    return <Trans id="agents.policy.waits.title">Posts from this agent wait for approval first.</Trans>;
  const { held, free } = parts;
  return (
    <Trans id="agents.policy.waits_some.title">
      Posts this agent sends through {held} wait for approval first. Through {free} they do not.
    </Trans>
  );
}

function ModeLine({ policy }: { policy: Policy }) {
  const supervised = useSupervisedBody(policy.daily_post_cap);
  return (
    <p data-testid="agent-mode" data-mode={policy.mode}>
      {policy.mode === "supervised" ? (
        <>
          <strong>
            <Trans id="agents.policy.supervised.title">
              A person approves before anything this agent writes goes out
            </Trans>
          </strong>{" "}
          {supervised}
        </>
      ) : (
        <strong>
          <PublishingLine policy={policy} />
        </strong>
      )}
    </p>
  );
}

function KindChoices(props: { value: string[]; onChange: (kinds: string[]) => void; readOnly: boolean }) {
  const { i18n } = useLingui();
  return (
    <CheckboxGroup
      value={props.value}
      onChange={props.onChange}
      isReadOnly={props.readOnly}
      className="flex flex-col gap-1"
    >
      <Label className="text-sm font-medium">
        <Trans id="agents.policy.kinds">What it may do</Trans>
      </Label>
      {KINDS.map((kind: Kind) => (
        <Checkbox
          key={kind}
          value={kind}
          data-testid={`agent-kind-${kind}`}
          className="group flex min-h-6 pointer-coarse:min-h-11 items-center gap-3 outline-none"
        >
          <Box />
          <span>{i18n._(KIND_NAMES[kind])}</span>
        </Checkbox>
      ))}
    </CheckboxGroup>
  );
}

const differs = (draft: Draft, policy: Policy, cap: number | null) =>
  draft.supervised !== (policy.mode === "supervised") ||
  cap !== policy.daily_post_cap ||
  !sameKinds(draft.kinds, policy.allowed_kinds);

const APART = "block font-body font-normal text-sm text-text-muted";

// Two agents may carry one name: a key shows the start of the key, an app who connected it and when.
function TellApart({ policy }: { policy: Policy }) {
  const prefs = useFormatPrefs();
  if (policy.public_id !== null) {
    const prefix = prefixOf({ public_id: policy.public_id });
    return (
      <span className={APART}>
        <code dir="ltr">{prefix}</code>
      </span>
    );
  }
  if (policy.holder_name === null || policy.granted_at === null) return null;
  const person = <DirText>{policy.holder_name}</DirText>;
  const day = formatDate(new Date(policy.granted_at), prefs, readZone(), { dateStyle: "medium" });
  const date = <DirText>{day}</DirText>;
  return (
    <span className={APART}>
      <Trans id="agents.policy.connected">
        {person}, connected {date}
      </Trans>
    </span>
  );
}

function CardTitle({ policy }: { policy: Policy }) {
  return (
    <h2 className="font-heading text-lg">
      <DirText>{policy.name}</DirText>
      <span className="ms-2 text-sm text-text-muted">
        {policy.kind === "key" ? (
          <Trans id="agents.policy.kind_key">API key</Trans>
        ) : (
          <Trans id="agents.policy.kind_app">Connected app</Trans>
        )}
      </span>
      <TellApart policy={policy} />
    </h2>
  );
}

function CapField(props: {
  value: string;
  invalid: boolean;
  readOnly: boolean;
  onChange: (v: string) => void;
}) {
  const { t } = useLingui();
  return (
    <>
      <TextField
        label={t({ id: "agents.policy.cap.label", message: "Daily post cap" })}
        testId="agent-cap"
        inputMode="numeric"
        isReadOnly={props.readOnly}
        value={props.value}
        onChange={props.onChange}
        {...(props.invalid
          ? {
              errorMessage: t({
                id: "agents.policy.cap_bad",
                message: "Enter a whole number from 0 to 1000.",
              }),
            }
          : {})}
      />
      <p className="text-sm text-text-muted">
        <Trans id="agents.policy.cap.help">Over the cap, posts wait for a person instead of failing.</Trans>
      </p>
    </>
  );
}

const CHANGED_FIRST = {
  what: <Trans id="agents.policy.changed.what">Someone changed this agent first</Trans>,
};

function PolicyCard({
  workspace,
  policy,
  canEdit,
  onSaved,
  reread,
}: {
  workspace: string;
  policy: Policy;
  canEdit: boolean;
  onSaved: () => void;
  reread: () => void;
}) {
  const [draft, setDraft] = useState<Draft>(() => draftOf(policy));
  const [confirming, setConfirming] = useState(false);
  const cap = parseCap(draft.cap);
  const changed = differs(draft, policy, cap);
  const set = (change: Partial<Draft>) => setDraft((now) => ({ ...now, ...change }));
  return (
    <Card as="section" aria-label={policy.name} data-testid="agent-policy" className="flex flex-col gap-4">
      <CardTitle policy={policy} />
      <ModeLine policy={policy} />
      <MeterLine policy={policy} />
      <Switch
        label={<Trans id="agents.policy.needsapproval.label">This agent needs approval</Trans>}
        isSelected={draft.supervised}
        onChange={(supervised) => {
          if (canEdit) set({ supervised });
        }}
        unavailable={!canEdit}
      />
      <CapField
        value={draft.cap}
        invalid={cap === null}
        readOnly={!canEdit}
        onChange={(value) => set({ cap: value })}
      />
      <KindChoices value={draft.kinds} onChange={(kinds) => set({ kinds })} readOnly={!canEdit} />
      {canEdit ? (
        <div>
          <Button
            rank="primary"
            data-testid="agent-save"
            aria-disabled={!changed || cap === null}
            onPress={() => {
              if (changed && cap !== null) setConfirming(true);
            }}
          >
            <Trans id="agents.policy.save">Save changes</Trans>
          </Button>
        </div>
      ) : null}
      <ConfirmSave
        workspace={workspace}
        policy={policy}
        draft={draft}
        cap={cap ?? policy.daily_post_cap}
        isOpen={confirming}
        onClose={() => setConfirming(false)}
        onSaved={onSaved}
        reread={reread}
      />
    </Card>
  );
}

function ConfirmSave({
  workspace,
  policy,
  draft,
  cap,
  isOpen,
  onClose,
  onSaved,
  reread,
}: {
  workspace: string;
  policy: Policy;
  draft: Draft;
  cap: number;
  isOpen: boolean;
  onClose: () => void;
  onSaved: () => void;
  reread: () => void;
}) {
  const stepUp = useStepUp();
  // The list is read again only once the dialog that says why is closed, since the new version remounts the card.
  const stale = useRef(false);
  const name = policy.name;
  return (
    <ConfirmChange
      title={
        <Trans id="agents.policy.confirm_title">
          Change what <DirText>{name}</DirText> may do?
        </Trans>
      }
      label={<Trans id="agents.policy.confirm">Confirm and save</Trans>}
      isOpen={isOpen}
      onClose={() => {
        onClose();
        if (stale.current) reread();
        stale.current = false;
      }}
      onFailure={(error) => {
        stale.current = error.details?.reason === "version_changed";
      }}
      copyFor={(error) => (error.details?.reason === "version_changed" ? CHANGED_FIRST : undefined)}
      run={async () => {
        await stepUp(() =>
          request(savedSchema, policyPath(workspace, policy.id), {
            method: "PUT",
            body: {
              expected_version: policy.version,
              mode: draft.supervised ? "supervised" : "bounded",
              daily_post_cap: cap,
              allowed_kinds: draft.kinds,
            },
          }),
        );
      }}
      onDone={onSaved}
    >
      <Impact policy={policy} draft={draft} cap={cap} />
    </ConfirmChange>
  );
}

const Title = () => <Trans id="agents.policy.title">Agents and AI</Trans>;

function Heading({ ref }: { ref?: Ref<HTMLHeadingElement> }) {
  return (
    <h1 ref={ref} tabIndex={-1} className="font-heading text-2xl outline-none">
      <Title />
    </h1>
  );
}

function Agents({ workspace, onSaved }: { workspace: Workspace; onSaved: () => void }) {
  const { state, reload, refresh } = useLoad(
    listSchema,
    `${policiesPath(workspace.id)}?limit=100`,
    0,
    requestPages,
  );
  const canEdit = ROLE_PERMISSIONS.admin.every((code) => workspace.permissions.includes(code));
  // The part below comes only once this list has its place, so nothing moves when the agents arrive.
  const settled = useFirstSettled([state.status]);
  return (
    <>
      <p className="text-text-muted">
        <Trans id="agents.policy.intro">
          Each API key and connected app that writes for you has a daily limit. Past it, a post waits for an
          Owner or an Admin. A new key, or an app connected again, starts with the default limit of up to 3
          posts a day.
        </Trans>
      </p>
      <Listed state={state} reload={reload} shape="cards" reserve="min-h-56">
        {(policies) =>
          policies.length === 0 ? (
            <EmptyState kind="first-use" title={<Trans id="agents.policy.empty_title">No agents yet</Trans>}>
              <Trans id="agents.policy.empty_body">
                An API key or a connected app appears here as soon as it is made for this workspace.
              </Trans>
            </EmptyState>
          ) : (
            <div className="flex flex-col gap-4">
              {policies.map((policy) => (
                <PolicyCard
                  key={`${policy.id}:${policy.version}`}
                  workspace={workspace.id}
                  policy={policy}
                  canEdit={canEdit}
                  reread={refresh}
                  onSaved={() => {
                    refresh();
                    onSaved();
                  }}
                />
              ))}
            </div>
          )
        }
      </Listed>
      {settled ? <AiParts workspace={workspace} /> : null}
    </>
  );
}

const NeedPermission = () => (
  <p>
    <Trans id="agents.policy.need_permission">
      You need the permission to manage developer settings to see this. Ask an owner or admin of this
      workspace.
    </Trans>
  </p>
);

// The words to avoid are for every reader of the workspace, while the writing features are on.
const showsWords = (workspace: Workspace) =>
  workspace.ai_writing && workspace.permissions.includes("posts.view");

// The usage section says whose key is in use, so it reads again after each change the keys section reports.
function AiParts({ workspace }: { workspace: Workspace }) {
  const [keyChanges, setKeyChanges] = useState(0);
  return (
    <>
      <AiUsageSection workspace={workspace} keyChanges={keyChanges} />
      <AiKeysSection workspace={workspace} changed={() => setKeyChanges((now) => now + 1)} />
      {showsWords(workspace) ? <WordsSection workspace={workspace} /> : null}
    </>
  );
}

// Each part of the page keeps its own permission: the agents' policies, AI usage and keys, and the words to avoid.
function Parts({ workspace }: { workspace: Workspace }) {
  const heading = useHeadingFocus();
  const { permissions } = workspace;
  const develops = permissions.includes("developers.manage");
  const reachesNothing = !develops && !permissions.includes("settings.manage") && !showsWords(workspace);
  return (
    <>
      <Heading ref={heading.ref} />
      {develops ? <Agents workspace={workspace} onSaved={heading.move} /> : null}
      {reachesNothing ? <NeedPermission /> : null}
      {develops ? null : <AiParts workspace={workspace} />}
    </>
  );
}

export function AgentsPage() {
  const { ws } = useParams();
  const data = useShellData();
  if ("error" in data) return <Heading />;
  const workspace = data.workspaces.find((candidate) => candidate.id === ws);
  if (!workspace) return <NotFoundPage />;
  return <Parts workspace={workspace} />;
}
