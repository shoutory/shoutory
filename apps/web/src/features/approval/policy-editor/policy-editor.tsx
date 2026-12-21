import { Trans, useLingui } from "@lingui/react/macro";
import { APPROVAL_ORIGINS, approvalPolicyAnswer } from "@shoutory/core/approval/policy";
import { useEffect, useState } from "react";
import { Checkbox } from "react-aria-components";
import { useBlocker, useParams } from "react-router";
import { useLoad } from "../../../account/use-load";
import { useStepUp } from "../../../auth/step-up";
import { ApiError, request, requestPages } from "../../../http/client";
import { NotFoundPage } from "../../../pages/system-pages";
import { type Member, membersSchema } from "../../../settings/members";
import { rolesSchema } from "../../../settings/roles";
import { useOnline } from "../../../shell/offline-banner";
import { isUnknownWorkspace, useCan, useSharesWithClients, useShellData } from "../../../shell/shell-data";
import { Button } from "../../../ui/button";
import { Dialog } from "../../../ui/dialog";
import { EmptyState } from "../../../ui/empty-state";
import { ErrorPanel } from "../../../ui/error-panel";
import { LoadingStatus } from "../../../ui/loading-status";
import { Switch } from "../../../ui/switch";
import {
  bodyOf,
  type Contact,
  canSave,
  contactsSchema,
  type Draft,
  draftOf,
  fingerprint,
  type PolicyAnswer,
  startDraft,
} from "./policy-data";
import { Preview, StepList } from "./policy-steps";
import { TurnOffDialog } from "./policy-turn-off";
import type { ContactRead, MemberRead, RoleRead } from "./step-dialog";

function useOriginWords(): Record<(typeof APPROVAL_ORIGINS)[number], string> {
  const { t } = useLingui();
  return {
    ui: t({ id: "approval.origin.ui", message: "Posts written in the composer" }),
    csv: t({ id: "approval.origin.csv", message: "Posts from a CSV import" }),
    rss: t({ id: "approval.origin.rss", message: "Posts from a feed" }),
    recurrence: t({ id: "approval.origin.recurrence", message: "Posts made by a recurring post" }),
    evergreen: t({ id: "approval.origin.evergreen", message: "Posts made by an evergreen pool" }),
    api: t({ id: "approval.origin.api", message: "Posts made through the API" }),
    mcp: t({ id: "approval.origin.mcp", message: "Posts made by an AI assistant" }),
  };
}

function Origins({ draft, onChange }: { draft: Draft; onChange: (origins: Draft["origins"]) => void }) {
  const words = useOriginWords();
  return (
    <fieldset className="flex flex-col gap-2">
      <legend className="text-sm font-medium">
        <Trans id="approval.origins">Which posts need approval</Trans>
      </legend>
      {APPROVAL_ORIGINS.map((origin) => (
        <Checkbox
          key={origin}
          data-testid="approval-origin"
          data-origin={origin}
          isSelected={draft.origins.includes(origin)}
          onChange={(on) =>
            onChange(on ? [...draft.origins, origin] : draft.origins.filter((one) => one !== origin))
          }
          className="flex min-h-6 pointer-coarse:min-h-11 items-center gap-3"
        >
          {words[origin]}
        </Checkbox>
      ))}
      {draft.origins.length === 0 ? (
        <p role="alert" className="text-sm text-danger" data-testid="approval-origins-problem">
          <Trans id="approval.origins.empty">Choose at least one kind of post.</Trans>
        </p>
      ) : (
        <p className="text-sm text-text-muted">
          <Trans id="approval.origins.hint">
            With every box ticked the policy covers every kind of post, including kinds added later.
          </Trans>
        </p>
      )}
    </fieldset>
  );
}

function Toggles({ draft, onChange }: { draft: Draft; onChange: (draft: Draft) => void }) {
  return (
    <div className="flex flex-col gap-3">
      <Switch
        label={<Trans id="approval.override">Let an Owner approve their own post</Trans>}
        isSelected={draft.allow_owner_override}
        onChange={(on) => onChange({ ...draft, allow_owner_override: on })}
      />
      <p className="text-sm text-text-muted">
        <Trans id="approval.override.hint">Changing this asks for your password again when you save.</Trans>
      </p>
      <Switch
        label={<Trans id="approval.deletes">Deleting a published post needs approval</Trans>}
        isSelected={draft.deletes_need_approval}
        onChange={(on) => onChange({ ...draft, deletes_need_approval: on })}
      />
    </div>
  );
}

// A change that is not saved stays on screen until the person chooses: the browser asks on a reload, and a move inside the
// app asks here.
function LeaveGuard({ dirty }: { dirty: boolean }) {
  const blocker = useBlocker(dirty);
  useEffect(() => {
    if (!dirty) return;
    const ask = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", ask);
    return () => window.removeEventListener("beforeunload", ask);
  }, [dirty]);
  if (blocker.state !== "blocked") return null;
  return (
    <Dialog
      isOpen
      role="alertdialog"
      onOpenChange={(open) => !open && blocker.reset()}
      title={<Trans id="approval.leave.title">Leave without saving?</Trans>}
    >
      <div className="flex flex-col gap-4" data-testid="approval-leave-dialog">
        <p>
          <Trans id="approval.leave.body">Your changes to the approval rules are not saved.</Trans>
        </p>
        <div className="flex flex-wrap justify-end gap-3">
          <Button data-testid="approval-leave-stay" onPress={() => blocker.reset()}>
            <Trans id="approval.leave.stay">Keep editing</Trans>
          </Button>
          <Button data-testid="approval-leave-go" onPress={() => blocker.proceed()}>
            <Trans id="approval.leave.go">Leave</Trans>
          </Button>
        </div>
      </div>
    </Dialog>
  );
}

function Refusal({ error, onReload }: { error: ApiError; onReload: () => void }) {
  const reason = error.details?.reason;
  const stale = reason === "version_changed" || reason === "policy_exists";
  return (
    <div className="flex flex-col gap-3" data-testid="approval-refusal">
      <ErrorPanel
        focusOnMount
        error={error}
        what={
          stale ? (
            <Trans id="approval.save.stale">Someone changed the approval rules first</Trans>
          ) : (
            <Trans id="approval.save.failed">We could not save the approval rules</Trans>
          )
        }
        meaning={
          stale ? (
            <Trans id="approval.save.stale.meaning">
              Nothing was saved, and your edits are still here. Reload to see the rules as they are now, then
              make your changes again.
            </Trans>
          ) : (
            <Trans id="approval.save.failed.meaning">Nothing was saved. Check the steps and try again.</Trans>
          )
        }
      />
      {stale ? (
        <div>
          <Button data-testid="approval-reload" onPress={onReload}>
            <Trans id="approval.reload">Reload the rules</Trans>
          </Button>
        </div>
      ) : null}
    </div>
  );
}

function useSave(
  ws: string,
  saved: PolicyAnswer,
  draft: Draft,
  contactList: readonly Contact[] | null,
  onSaved: (answer: PolicyAnswer) => void,
) {
  const stepUp = useStepUp();
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<ApiError | null>(null);
  const run = async () => {
    if (busy || !canSave(draft, contactList)) return;
    setBusy(true);
    setRefused(null);
    try {
      const body = bodyOf(draft, saved.policy?.version ?? null);
      const path = `/api/v1/workspaces/${ws}/approval-policy`;
      onSaved(await stepUp(() => request(approvalPolicyAnswer, path, { method: "PUT", body })));
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      setRefused(error);
    } finally {
      setBusy(false);
    }
  };
  return { busy, refused, run };
}

function PolicyForm({
  ws,
  answer,
  members,
  roles,
  contacts,
  onReload,
  onTurnedOff,
}: {
  ws: string;
  answer: PolicyAnswer;
  members: MemberRead;
  roles: RoleRead;
  contacts: ContactRead;
  onReload: () => void;
  onTurnedOff: () => void;
}) {
  const online = useOnline();
  const [saved, setSaved] = useState(answer);
  const [draft, setDraft] = useState(() => (answer.policy ? draftOf(answer.policy) : startDraft()));
  const [base, setBase] = useState(() => fingerprint(draft));
  const [started, setStarted] = useState(answer.policy !== null);
  const [done, setDone] = useState(false);
  const [asking, setAsking] = useState(false);
  const contactList = contacts?.state.status === "done" ? contacts.state.data : null;
  const save = useSave(ws, saved, draft, contactList, (next) => {
    setSaved(next);
    setBase(fingerprint(draft));
    setDone(true);
  });
  if (!started) return <FirstUse onStart={() => setStarted(true)} />;
  const list: Member[] = members.state.status === "done" ? members.state.data : [];
  const dirty = fingerprint(draft) !== base;
  const sendable = dirty || saved.policy === null;
  const edit = (next: Draft) => {
    setDone(false);
    setDraft(next);
  };
  return (
    <div className="flex flex-col gap-6" data-testid="approval-form">
      <LeaveGuard dirty={dirty} />
      <Toggles draft={draft} onChange={edit} />
      <Origins draft={draft} onChange={(origins) => edit({ ...draft, origins })} />
      <StepList
        steps={draft.steps}
        members={members}
        roles={roles}
        contacts={contacts}
        onChange={(steps) => edit({ ...draft, steps })}
      />
      <Preview
        draft={draft}
        members={list}
        roles={roles.state.status === "done" ? roles.state.data : []}
        contacts={contacts}
      />
      {save.refused ? <Refusal error={save.refused} onReload={onReload} /> : null}
      <div className="flex flex-wrap items-center gap-3">
        <Button
          data-testid="approval-save"
          busy={save.busy}
          onPress={() => void save.run()}
          {...(!online || save.busy || !canSave(draft, contactList) || !sendable
            ? { "aria-disabled": true as const }
            : {})}
        >
          <Trans id="approval.save">Save approval rules</Trans>
        </Button>
        {saved.policy ? (
          <Button data-testid="approval-off" onPress={() => setAsking(true)}>
            <Trans id="approval.off">Turn approval off</Trans>
          </Button>
        ) : null}
        <p role="status" data-testid="approval-saved">
          {done ? <Trans id="approval.saved">Approval rules saved.</Trans> : null}
        </p>
      </div>
      {asking && saved.policy ? (
        <TurnOffDialog
          workspace={ws}
          version={saved.policy.version}
          onClose={() => setAsking(false)}
          onDone={onTurnedOff}
        />
      ) : null}
    </div>
  );
}

function FirstUse({ onStart }: { onStart: () => void }) {
  const { t } = useLingui();
  return (
    <EmptyState
      kind="first-use"
      title={<Trans id="approval.empty.title">Posts do not need approval yet</Trans>}
      action={{
        label: t({ id: "approval.empty.action", message: "Set up approval" }),
        onPress: onStart,
        testId: "approval-start",
      }}
    >
      <Trans id="approval.empty.body">
        An approval policy lists the steps a post goes through before it can be scheduled. Until you set one
        up, posts are scheduled without approval.
      </Trans>
    </EmptyState>
  );
}

function Denied() {
  return (
    <section className="flex flex-col gap-3" data-testid="approval-denied">
      <h1 tabIndex={-1} className="font-heading text-2xl outline-none">
        <Trans id="approval.title">Approval policy</Trans>
      </h1>
      <p>
        <Trans id="approval.denied">Only an Owner or an Admin can read or change the approval rules.</Trans>
      </p>
    </section>
  );
}

// The contacts are read only where the install has clients and the person may manage them; otherwise nothing asks and
// no client step is offered.
function Editor({ ws }: { ws: string }) {
  const withClients = useSharesWithClients(ws);
  const mayBind = useCan(ws, "portal.manage");
  return withClients && mayBind ? <EditorWithContacts ws={ws} /> : <EditorPage ws={ws} contacts={null} />;
}

function EditorWithContacts({ ws }: { ws: string }) {
  const contacts = useLoad<Contact[]>(
    contactsSchema,
    `/api/v1/workspaces/${ws}/portal/contacts?limit=100`,
    0,
    requestPages,
  );
  return <EditorPage ws={ws} contacts={{ state: contacts.state, reload: contacts.reload }} />;
}

function EditorPage({ ws, contacts }: { ws: string; contacts: ContactRead }) {
  const load = useLoad(approvalPolicyAnswer, `/api/v1/workspaces/${ws}/approval-policy`);
  const members = useLoad<Member[]>(
    membersSchema,
    `/api/v1/workspaces/${ws}/members?limit=100`,
    0,
    requestPages,
  );
  const roles = useLoad(rolesSchema, `/api/v1/workspaces/${ws}/roles`);
  const [off, setOff] = useState(false);
  if (load.state.status === "failed") {
    if (load.state.error.state === "forbidden") return <Denied />;
    return (
      <ErrorPanel
        focusOnMount
        error={load.state.error}
        what={<Trans id="approval.load.what">We could not load the approval rules</Trans>}
        meaning={<Trans id="approval.load.meaning">Nothing was changed. Try again.</Trans>}
        onRetry={load.reload}
      />
    );
  }
  if (load.state.status === "loading") {
    return (
      <LoadingStatus
        shape="form"
        label={<Trans id="approval.loading">Loading the approval rules</Trans>}
        retry={load.reload}
        reserve="min-h-24"
      />
    );
  }
  return (
    <section className="flex flex-col gap-6" data-testid="approval-page">
      <h1 tabIndex={-1} data-testid="approval-heading" className="font-heading text-2xl outline-none">
        <Trans id="approval.title">Approval policy</Trans>
      </h1>
      <p role="status" data-testid="approval-required">
        {load.state.data.approval_required ? (
          <Trans id="approval.required">New posts need approval before they are scheduled.</Trans>
        ) : off ? (
          <Trans id="approval.turned_off">Approval is turned off.</Trans>
        ) : null}
      </p>
      <PolicyForm
        key={load.state.data.policy?.id ?? "none"}
        ws={ws}
        answer={load.state.data}
        members={members}
        roles={roles}
        contacts={contacts}
        onReload={load.reload}
        onTurnedOff={() => {
          setOff(true);
          load.reload();
        }}
      />
    </section>
  );
}

export function ApprovalPolicyPage() {
  const { ws = "" } = useParams();
  const shell = useShellData();
  const canManage = useCan(ws, "settings.manage");
  if (isUnknownWorkspace(shell, ws)) return <NotFoundPage />;
  return canManage ? <Editor ws={ws} /> : <Denied />;
}
