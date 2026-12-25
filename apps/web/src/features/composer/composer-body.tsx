import { Trans } from "@lingui/react/macro";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate, useRouteLoaderData } from "react-router";
import { z } from "zod";
import { ApiError, keyedPost, request } from "../../http/client";
import { SESSION_ROUTE_ID, type Session } from "../../session/session";
import type { Workspace } from "../../shell/shell-data";
import { Banner } from "../../ui/banner";
import { Button } from "../../ui/button";
import { isolate } from "../../ui/dir-text";
import { ErrorPanel } from "../../ui/error-panel";
import { type Channel, RECONNECTABLE } from "../channels/channel-facts";
import { SavedPostFiling } from "../labels/post-filing";
import { duplicated } from "../posts/post-effects";
import { layersOf } from "./channel-layer";
import { ChannelPicker } from "./channel-picker";
import {
  type Approval,
  type Doc,
  type HashtagWarning,
  hashtagWarningsOf,
  type Issue,
  isLive,
  issuesOf,
  localeOnlyChange,
  mediaOf,
  type Provider,
  revertLocales,
  substitute,
  type Target,
  toDraft,
  variantKey,
  withChannels,
} from "./composer-data";
import { useSaver } from "./composer-save";
import { ConflictDialog } from "./conflict-dialog";
import { turnedOff, ValidationPanel } from "./counters";
import { EditBar } from "./edit-bar";
import { HelpersBar } from "./helpers/helpers-bar";
import { useVariables } from "./helpers/use-variables";
import { VariablesProvider } from "./helpers/variables-context";
import { useMediaFacts } from "./media-state";
import { Preview } from "./preview";
import { PublishBar } from "./publish-bar";
import { RestoreOffer, SaveFailure, SaveIndicator, UnsavedNote } from "./save-status";
import { type Channels, VariantEditor } from "./variant-editor";
import { VersionsPanel } from "./versions-panel";

export interface Initial {
  postId: string | undefined;
  version: string | null;
  doc: Doc;
  /** The schedule field's first value, as `YYYY-MM-DDTHH:mm`, when the new post was opened from a time on the calendar. */
  scheduleFrom?: string;
}

export interface Refs {
  providers: ReadonlyMap<string, Provider>;
  channels: readonly Channel[];
  zone: string;
}

const createdSchema = z.object({ id: z.string() });

function useChannelFacts({ providers, channels }: Refs): Channels {
  return useMemo(() => {
    const byId = new Map(channels.map((channel) => [channel.id, channel]));
    // A channel of a server that states its own limits is held to those.
    const limited = new Map(
      channels.flatMap((channel) => {
        const provider = providers.get(channel.provider_id);
        if (!provider) return [];
        const limits = channel.limits ? { ...provider.limits, ...channel.limits } : provider.limits;
        return [[channel.id, { ...provider, limits }] as const];
      }),
    );
    return {
      layerOf: layersOf(channels),
      nameOf: (id) => {
        const channel = byId.get(id);
        return channel?.nickname ?? channel?.display_name ?? id;
      },
      providerOf: (id) => limited.get(id),
      okOf: (id) => !RECONNECTABLE.has(byId.get(id)?.connection_state ?? ""),
      offOf: (id) => byId.get(id)?.connection_state === "disabled",
    };
  }, [providers, channels]);
}

const LOCALE_REFUSAL = "variant_has_history";

// A save the server refused because a variant with a posting record changed its language: the language it had comes back,
// on the same tab, and the field says why.
function useLocaleRefusal(
  saver: ReturnType<typeof useSaver>,
  now: { doc: Doc; tab: string },
  actions: { setDoc: (doc: Doc) => void; setTab: (tab: string) => void },
) {
  const [refused, setRefused] = useState(false);
  const latest = useRef({ saver, now, actions });
  latest.current = { saver, now, actions };
  const failure = saver.failure;
  useEffect(() => {
    if (failure?.details?.reason !== LOCALE_REFUSAL) return;
    const { saver: current, now: shown, actions: act } = latest.current;
    if (!localeOnlyChange(shown.doc, current.savedJson())) return;
    const back = revertLocales(shown.doc, current.savedJson());
    setRefused(true);
    act.setDoc(back);
    const was = back.variants[shown.doc.variants.findIndex((one) => variantKey(one) === shown.tab)];
    if (was) act.setTab(variantKey(was));
  }, [failure]);
  return { refused, clear: () => setRefused(false) };
}

// The tab being edited, and the jump from a check to the field it names.
function useFields(doc: Doc, saver: ReturnType<typeof useSaver>, setDoc: (doc: Doc) => void) {
  const [tab, setTab] = useState("all");
  const [focus, setFocus] = useState<string | null>(null);
  useEffect(() => {
    if (focus === null) return;
    document.querySelector<HTMLElement>(`[data-field="${focus}"]`)?.focus();
    setFocus(null);
  }, [focus]);
  const go = (issue: Issue) => {
    const variant = doc.variants.find((one) => variantKey(one) === issue.variant);
    const own = issue.key !== "text" || variant?.override !== null;
    setTab(own ? issue.variant : "all");
    setFocus(own ? `${issue.key}:${issue.variant}` : "text:all");
  };
  const active = tab === "all" || doc.variants.some((one) => variantKey(one) === tab) ? tab : "all";
  const locale = useLocaleRefusal(saver, { doc, tab: active }, { setDoc, setTab });
  return { tab: active, setTab, go, locale, savedAt: saver.savedAt?.getTime() ?? 0 };
}

function SaveSurface({
  saver,
  workspace,
  doc,
  channels,
}: {
  saver: ReturnType<typeof useSaver>;
  workspace: string;
  doc: Doc;
  channels: Channels;
}) {
  return (
    <>
      <RestoreOffer offer={saver.offer} onRestore={saver.restore} onDiscard={saver.discard} />
      {saver.conflict !== null && saver.postId ? (
        <ConflictDialog
          base={`/api/v1/workspaces/${workspace}`}
          postId={saver.postId}
          theirs={saver.conflict}
          mine={doc}
          nameOf={channels.nameOf}
          layerOf={channels.layerOf}
          onKeepMine={() => saver.keepMine(saver.conflict ?? "")}
          onUseTheirs={(theirs) => saver.adopt(theirs, saver.conflict ?? "")}
        />
      ) : null}
    </>
  );
}

// The copy of what is on screen as a new draft, opened for editing. A saved post is copied by the server, which leaves
// out the channels nobody can reach and names them; a draft that was never saved has nothing to copy from and is created.
function useDuplicate(workspace: string, doc: Doc, postId: string | undefined) {
  const navigate = useNavigate();
  const running = useRef(false);
  const [post] = useState(keyedPost);
  const [failure, setFailure] = useState<ApiError | null>(null);
  const duplicate = async () => {
    if (running.current) return;
    running.current = true;
    setFailure(null);
    const base = `/api/v1/workspaces/${workspace}/posts`;
    try {
      if (postId === undefined) {
        const made = await request(createdSchema, base, { method: "POST", body: { draft: toDraft(doc) } });
        void navigate(`/w/${workspace}/posts/${made.id}/edit`);
      } else {
        const made = await post(duplicated, `${base}/${postId}/duplicate`, { draft: toDraft(doc) });
        void navigate(`/w/${workspace}/posts/${made.id}/edit`, { state: { dropped: made.dropped } });
      }
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      setFailure(error);
    } finally {
      running.current = false;
    }
  };
  return { duplicate: () => void duplicate(), failure };
}

// A save that names a card whose picture is still being prepared is refused, so it waits for the picture.
function usePreparingCard(workspace: string, doc: Doc): boolean {
  const ids = doc.variants.flatMap((variant) =>
    variant.card?.image && mediaOf(doc, variant).length === 0 ? [variant.card.image.media_id] : [],
  );
  const { facts } = useMediaFacts(workspace, [...new Set(ids)]);
  return ids.some((id) => {
    const state = facts.get(id)?.state;
    return state !== undefined && state !== "ready" && state !== "rejected";
  });
}

// The document being written and its saves; a new post moves to its own address once the server has made it.
function useDraft(args: {
  workspace: string;
  initial: Initial;
  canEdit: boolean;
  targets: readonly Target[];
  values: Readonly<Record<string, string>>;
  onCreated: (id: string) => void;
  onRefresh: () => void;
}) {
  const navigate = useNavigate();
  const [doc, setDoc] = useState(args.initial.doc);
  // A post that is live is changed by an edit the person sends, never by a draft saved as they type.
  const editing = isLive(args.targets);
  const session = useRouteLoaderData(SESSION_ROUTE_ID) as Session;
  const preparing = usePreparingCard(args.workspace, doc);
  const saver = useSaver({
    notYet: preparing,
    userId: session.user.id,
    workspace: args.workspace,
    postId: args.initial.postId,
    version: args.initial.version,
    doc,
    canSave: args.canEdit && !editing,
    values: args.values,
    onCreated: (id) => {
      args.onCreated(id);
      void navigate(`/w/${args.workspace}/posts/${id}/edit`, { replace: true });
    },
    onReplace: setDoc,
  });
  const { savedAt } = saver;
  const refresh = useRef(args.onRefresh);
  refresh.current = args.onRefresh;
  // What the server now says each target may do follows each save.
  useEffect(() => {
    if (savedAt !== null) refresh.current();
  }, [savedAt]);
  return { doc, setDoc, saver, editing };
}

interface FieldsProps {
  workspace: string;
  /** The saved post on screen, whose labels a template made from it keeps; none for a new post. */
  postId: string | undefined;
  refs: Refs;
  doc: Doc;
  onDoc: (doc: Doc) => void;
  onUpdate: (change: (doc: Doc) => Doc) => void;
  onChannels: (ids: string[]) => void;
  channels: Channels;
  view: {
    tab: string;
    setTab: (tab: string) => void;
    go: (issue: Issue) => void;
    locale: { refused: boolean; clear: () => void };
    savedAt: number;
  };
  refused: readonly Issue[];
  targets: readonly Target[];
  warnings: readonly HashtagWarning[];
  /** A saved row of the drawer changed, so the values of the variables are read again. */
  onChanged: () => void;
  readOnly: boolean;
  onBlur: () => void;
  /** What stands under the fields. */
  checks: ReactNode;
}

function Fields({
  workspace,
  postId,
  refs,
  doc,
  onDoc,
  onUpdate,
  onChannels,
  channels,
  view,
  refused,
  targets,
  warnings,
  onChanged,
  readOnly,
  onBlur,
  checks,
}: FieldsProps) {
  return (
    <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_24rem]">
      <div className="flex flex-col gap-6">
        <ChannelPicker
          workspace={workspace}
          channels={refs.channels}
          providers={refs.providers}
          selected={doc.variants.map((variant) => variant.channelId)}
          onChange={onChannels}
          readOnly={readOnly}
          locked={isLive(targets)}
        />
        <HelpersBar
          workspace={workspace}
          postId={postId}
          canEdit={!readOnly}
          doc={doc}
          tab={view.tab}
          channels={channels}
          warnings={warnings}
          onDoc={onDoc}
          onTab={view.setTab}
          onChanged={onChanged}
        />
        <VariantEditor
          doc={doc}
          onDoc={(next) => {
            view.locale.clear();
            onDoc(next);
          }}
          onUpdate={onUpdate}
          workspace={workspace}
          channels={channels}
          tab={view.tab}
          onTab={view.setTab}
          refused={refused}
          targets={targets}
          localeRefused={view.locale.refused}
          savedAt={view.savedAt}
          readOnly={readOnly}
          onBlur={onBlur}
        />
        {checks}
      </div>
      <Preview
        workspace={workspace}
        doc={doc}
        nameOf={channels.nameOf}
        providerOf={channels.providerOf}
        tab={view.tab}
      />
    </div>
  );
}

// The fields and, below them in the checks, why a save was refused.
function Writing({
  saver,
  issues,
  ...fields
}: Omit<FieldsProps, "onBlur" | "checks"> & {
  saver: ReturnType<typeof useSaver>;
  issues: readonly Issue[];
}) {
  const { workspace, doc, channels, view, onDoc, warnings } = fields;
  // A refused change of language is shown at the field, not as a failed save.
  const hidden = view.locale.refused && saver.failure?.details?.reason === LOCALE_REFUSAL;
  const heading = useRef<HTMLHeadingElement>(null);
  const failure =
    saver.failure && !hidden
      ? {
          error: saver.failure,
          workspace,
          doc,
          channels,
          onDoc,
          onRetry: () => void saver.saveNow(),
          onActed: () => heading.current?.focus(),
        }
      : null;
  return (
    <>
      <SaveSurface saver={saver} workspace={workspace} doc={doc} channels={channels} />
      <Fields
        {...fields}
        onBlur={() => void saver.saveNow()}
        checks={
          <ValidationPanel
            issues={issues}
            warnings={warnings}
            doc={doc}
            unsaved={failure && <UnsavedNote />}
            refusal={failure && <SaveFailure {...failure} />}
            heading={heading}
            channels={channels}
            onGo={view.go}
          />
        }
      />
    </>
  );
}

function ReadOnlyNote({ reason }: { reason: string | null }) {
  if (reason === null) return null;
  return (
    <Banner tone="info">
      <span data-testid="composer-readonly">{reason}</span>
    </Banner>
  );
}

const copiedState = z.object({ dropped: z.array(z.string()) });

// The channels a copy left out arrive in the router state of the copy's address. They are read once and the state is
// cleared, so a reload does not repeat the note.
function useDroppedOnce(): readonly string[] {
  const location = useLocation();
  const navigate = useNavigate();
  const [dropped] = useState(() => {
    const found = copiedState.safeParse(location.state);
    return found.success ? found.data.dropped : [];
  });
  const cleared = useRef(false);
  useEffect(() => {
    if (dropped.length === 0 || cleared.current) return;
    cleared.current = true;
    void navigate(`${location.pathname}${location.search}`, { replace: true, state: null });
  }, [dropped, location.pathname, location.search, navigate]);
  return dropped;
}

// The labels and campaign of a saved post; a post that was never saved has none.
function Filing({
  workspace,
  postId,
  canEdit,
}: {
  workspace: string;
  postId: string | undefined;
  canEdit: boolean;
}) {
  if (postId === undefined) return null;
  return <SavedPostFiling workspace={workspace} postId={postId} canEdit={canEdit} />;
}

function DroppedNote({ nameOf }: { nameOf: (id: string) => string }) {
  const ids = useDroppedOnce();
  const [open, setOpen] = useState(true);
  if (ids.length === 0 || !open) return null;
  const names = ids.map((id) => isolate(nameOf(id))).join(", ");
  return (
    <Banner tone="attention">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <span data-testid="copy-dropped">
          <Trans id="composer.copy.dropped">
            Not copied, because they are turned off or disconnected: {names}.
          </Trans>
        </span>
        <Button data-testid="copy-dropped-dismiss" onPress={() => setOpen(false)}>
          <Trans id="composer.copy.dismiss">Dismiss</Trans>
        </Button>
      </div>
    </Banner>
  );
}

function CopyFailure({ error }: { error: ApiError }) {
  return (
    <ErrorPanel
      error={error}
      what={<Trans id="composer.copy.what">We could not make a copy</Trans>}
      meaning={<Trans id="composer.copy.meaning">Nothing was changed. Try again.</Trans>}
    />
  );
}

// What is checked and counted is the text as it will be sent: the values of the variables written in.
function useChecks(
  workspace: string,
  doc: Doc,
  values: Readonly<Record<string, string>>,
  channels: Channels,
) {
  const shown = useMemo(() => substitute(doc, values), [doc, values]);
  const used = shown.variants.flatMap((variant) => mediaOf(shown, variant).map((one) => one.media_id));
  const { facts } = useMediaFacts(workspace, [...new Set(used)]);
  const issues = useMemo(() => issuesOf(shown, channels.providerOf, facts), [shown, channels, facts]);
  const warnings = useMemo(() => hashtagWarningsOf(shown, channels.providerOf), [shown, channels]);
  return { issues, warnings };
}

// The document, its saves, the values of the variables and what the text as it will be sent is checked against.
function useComposerState(args: {
  workspace: string;
  initial: Initial;
  canEdit: boolean;
  targets: readonly Target[];
  channels: Channels;
  onCreated: (id: string) => void;
  onRefresh: () => void;
}) {
  const [refused, setRefused] = useState<Issue[]>([]);
  const { values, reread } = useVariables(args.workspace);
  const draft = useDraft({ ...args, values });
  const checks = useChecks(args.workspace, draft.doc, values, args.channels);
  const changeDoc = (next: Doc) => {
    draft.setDoc(next);
    setRefused([]);
  };
  const updateDoc = (change: (now: Doc) => Doc) => {
    draft.setDoc(change);
    setRefused([]);
  };
  const copy = useDuplicate(args.workspace, draft.doc, args.initial.postId);
  return { ...draft, ...checks, copy, values, reread, refused, setRefused, changeDoc, updateDoc };
}

interface ComposerProps {
  workspace: Workspace;
  refs: Refs;
  initial: Initial;
  canEdit: boolean;
  reason: string | null;
  targets: readonly Target[];
  approval: Approval;
  onCreated: (id: string) => void;
  onRefresh: () => void;
}

export function Composer({
  workspace,
  refs,
  initial,
  canEdit,
  reason,
  targets,
  approval,
  onCreated,
  onRefresh,
}: ComposerProps) {
  const channels = useChannelFacts(refs);
  const state = useComposerState({
    workspace: workspace.id,
    initial,
    canEdit,
    targets,
    channels,
    onCreated,
    onRefresh,
  });
  const { doc, setDoc, saver, editing, values, copy } = state;
  const view = useFields(doc, saver, setDoc);
  return (
    <VariablesProvider value={values}>
      <div className="flex flex-col gap-6">
        <ReadOnlyNote reason={reason} />
        <DroppedNote nameOf={channels.nameOf} />
        <Writing
          saver={saver}
          workspace={workspace.id}
          postId={initial.postId}
          refs={refs}
          doc={doc}
          onDoc={state.changeDoc}
          targets={targets}
          onUpdate={state.updateDoc}
          onChannels={(ids) => setDoc((now) => withChannels(now, ids, channels.layerOf))}
          channels={channels}
          view={view}
          refused={state.refused}
          issues={state.issues}
          warnings={state.warnings}
          onChanged={state.reread}
          readOnly={!canEdit}
        />
        {copy.failure ? <CopyFailure error={copy.failure} /> : null}
        <Filing workspace={workspace.id} postId={initial.postId} canEdit={canEdit} />
        <Footer
          saver={saver}
          workspace={workspace.id}
          zone={refs.zone}
          scheduleFrom={initial.scheduleFrom}
          channels={channels}
          doc={doc}
          targets={targets}
          approval={approval}
          issues={state.issues}
          canEdit={canEdit}
          edit={editing ? { doc, loaded: initial.doc } : null}
          actions={{ onIssues: state.setRefused, onDuplicate: copy.duplicate, onRefresh }}
        />
      </div>
    </VariablesProvider>
  );
}

// The save state, the version history and the controls that schedule or publish.
function Footer({
  saver,
  workspace,
  zone,
  scheduleFrom,
  channels,
  doc,
  targets,
  approval,
  issues,
  canEdit,
  edit,
  actions,
}: {
  saver: ReturnType<typeof useSaver>;
  workspace: string;
  zone: string;
  scheduleFrom: string | undefined;
  channels: Channels;
  doc: Doc;
  targets: readonly Target[];
  approval: Approval;
  issues: readonly Issue[];
  canEdit: boolean;
  /** Set for a post that is live: what is on screen and what was loaded. */
  edit: { doc: Doc; loaded: Doc } | null;
  actions: { onIssues: (issues: Issue[]) => void; onDuplicate: () => void; onRefresh: () => void };
}) {
  return (
    <>
      <SaveIndicator state={saver.state} savedAt={saver.savedAt} online={saver.online} />
      {canEdit && edit && saver.postId ? (
        <EditBar
          workspace={workspace}
          postId={saver.postId}
          doc={edit.doc}
          loaded={edit.loaded}
          targets={targets}
          issues={issues}
          online={saver.online}
          version={saver.currentVersion}
          onDuplicate={actions.onDuplicate}
          onReload={() => window.location.reload()}
        />
      ) : null}
      {saver.postId && !edit ? (
        <VersionsPanel
          workspace={workspace}
          postId={saver.postId}
          nameOf={channels.nameOf}
          layerOf={channels.layerOf}
          beforeRestore={saver.saveNow}
          currentVersion={saver.currentVersion}
          onRestored={saver.adopt}
        />
      ) : null}
      {canEdit && !edit ? (
        <PublishBar
          workspace={workspace}
          postId={saver.postId}
          zone={zone}
          {...(scheduleFrom === undefined ? {} : { initialWhen: scheduleFrom })}
          selected={doc.variants.map(variantKey)}
          off={turnedOff(doc, channels)}
          targets={targets}
          approval={approval}
          channelOk={channels.okOf}
          nameOf={channels.nameOf}
          issues={issues}
          saveState={saver.state}
          online={saver.online}
          saveNow={saver.saveNow}
          onIssues={actions.onIssues}
          onEdit={actions.onRefresh}
          onDuplicate={actions.onDuplicate}
          onChanged={actions.onRefresh}
        />
      ) : null}
    </>
  );
}
