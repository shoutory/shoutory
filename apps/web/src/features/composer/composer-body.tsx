import { Trans } from "@lingui/react/macro";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation, useNavigate, useRouteLoaderData } from "react-router";
import { z } from "zod";
import { ApiError, keyedPost, request } from "../../http/client";
import { SESSION_ROUTE_ID, type Session } from "../../session/session";
import { useAiWriting, type Workspace } from "../../shell/shell-data";
import { Banner } from "../../ui/banner";
import { Button } from "../../ui/button";
import { nameList } from "../../ui/dir-text";
import { ErrorPanel } from "../../ui/error-panel";
import { type Channel, RECONNECTABLE } from "../channels/channel-facts";
import { SavedPostFiling } from "../labels/post-filing";
import { duplicated, leftOutOf } from "../posts/post-effects";
import { AssistantProvider } from "./assistant/assistant";
import { layersOf } from "./channel-layer";
import { ChannelPicker } from "./channel-picker";
import {
  type Approval,
  asStored,
  type Doc,
  hashtagWarningsOf,
  type Issue,
  isEditing,
  isLive,
  isOnItsWay,
  isSending,
  isStuck,
  issuesOf,
  isToBeSent,
  localeOnlyChange,
  mediaOf,
  outKeys,
  type Provider,
  revertLocales,
  sentKeys,
  stillWarningsOf,
  substitute,
  type Target,
  toDraft,
  variantKey,
  type Warned,
  withChannels,
} from "./composer-data";
import { useSaver } from "./composer-save";
import { ConflictDialog } from "./conflict-dialog";
import { turnedOff, ValidationPanel } from "./counters";
import { type EditAnswer, EditBar, editableKeys } from "./edit-bar";
import { EditLocked } from "./edit-lock";
import { HeldLinks, heldIssues, useHeldLinks } from "./held-links";
import { HelpersBar } from "./helpers/helpers-bar";
import { useVariables } from "./helpers/use-variables";
import { VariablesProvider } from "./helpers/variables-context";
import { useMediaFacts } from "./media-state";
import { Preview } from "./preview";
import { PublishBar, type Sent } from "./publish-bar";
import { useReadWhile } from "./read-while";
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
        void navigate(`/w/${workspace}/posts/${made.id}/edit`, { state: leftOutOf(made) });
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

// A channel with an edit is changed by an edit the person sends, never by a draft saved as they type. On a post that is
// out on one channel and still to go on another both happen, each for its own channels. A waiting edit holds the second:
// any save would take it back.
function useRoads(targets: readonly Target[], waiting: string | null) {
  // The request an edit was just answered with holds the page until the post is read again, which then decides.
  const [asked, setAsked] = useState<{ id: string; at: readonly Target[] } | null>(null);
  const editing = isEditing(targets);
  const stillToGo = targets.some((one) => one.published_at === null);
  return {
    editing,
    both: editing && stillToGo,
    // No channel is still to go, so nothing here is a draft, also while a change is being sent and no edit is listed.
    out: targets.length > 0 && !stillToGo,
    held: stillToGo && isLive(targets) ? (asked?.at === targets ? asked.id : waiting) : null,
    sent: sentKeys(targets),
    waitsFor: (id: string | null) => setAsked(id === null ? null : { id, at: targets }),
  };
}

interface DraftArgs {
  workspace: string;
  initial: Initial;
  canEdit: boolean;
  targets: readonly Target[];
  waiting: string | null;
  values: Readonly<Record<string, string>>;
  onCreated: (id: string) => void;
  onRefresh: () => void;
}

// The document being written and its saves; a new post moves to its own address once the server has made it.
function useDraft(args: DraftArgs) {
  const navigate = useNavigate();
  const [doc, setDoc] = useState(args.initial.doc);
  const roads = useRoads(args.targets, args.waiting);
  const session = useRouteLoaderData(SESSION_ROUTE_ID) as Session;
  const preparing = usePreparingCard(args.workspace, doc);
  const saver = useSaver({
    notYet: preparing,
    userId: session.user.id,
    workspace: args.workspace,
    postId: args.initial.postId,
    version: args.initial.version,
    doc,
    sent: roads.out ? undefined : roads.sent,
    canSave: args.canEdit && !roads.out && roads.held === null,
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
  // An edit that went out is what its channels now hold; one that waits for approval changed nothing yet.
  const edited = (answer: EditAnswer) => {
    if (answer.outcome === "needs_approval") roads.waitsFor(answer.request_id ?? null);
    else {
      const saved = JSON.parse(saver.savedJson()) as Doc;
      const next = asStored(saved, substitute(doc, args.values), editableKeys(args.targets));
      saver.rebase(next, answer.version_id);
    }
    saver.settled();
    refresh.current();
  };
  return { doc, setDoc, saver, roads, edited };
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
  warnings: readonly Warned[];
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
          scheduled={new Set(targets.filter(isToBeSent).map((one) => one.channel_id))}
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
  const assisted = useAiWriting(workspace) && !fields.readOnly;
  return (
    <AssistantProvider
      on={assisted}
      workspace={workspace}
      doc={doc}
      onUpdate={fields.onUpdate}
      channels={channels}
    >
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
            unwritten={saver.postId === undefined && saver.state === "saved"}
            refusal={failure && <SaveFailure {...failure} />}
            heading={heading}
            channels={channels}
            onGo={view.go}
          />
        }
      />
    </AssistantProvider>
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

const copiedState = z.object({ dropped: z.array(z.string()), not_repeated: z.array(z.string()).default([]) });
const NOTHING_LEFT_OUT: z.infer<typeof copiedState> = { dropped: [], not_repeated: [] };

// The channels a copy left out arrive in the router state of the copy's address. They are read once and the state is
// cleared, so a reload does not repeat the note.
function useLeftOutOnce() {
  const location = useLocation();
  const navigate = useNavigate();
  const [left] = useState(() => {
    const found = copiedState.safeParse(location.state);
    return found.success ? found.data : NOTHING_LEFT_OUT;
  });
  const cleared = useRef(false);
  useEffect(() => {
    if (left.dropped.length + left.not_repeated.length === 0 || cleared.current) return;
    cleared.current = true;
    void navigate(`${location.pathname}${location.search}`, { replace: true, state: null });
  }, [left, location.pathname, location.search, navigate]);
  return left;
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
  const left = useLeftOutOnce();
  const [open, setOpen] = useState(true);
  if (left.dropped.length + left.not_repeated.length === 0 || !open) return null;
  const namesOf = (ids: readonly string[]) => nameList(ids.map(nameOf));
  return (
    <Banner tone="attention">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-col gap-1">
          {left.dropped.length === 0 ? null : <Unreachable names={namesOf(left.dropped)} />}
          {left.not_repeated.length === 0 ? null : <NotRepeated names={namesOf(left.not_repeated)} />}
        </div>
        <Button data-testid="copy-dropped-dismiss" onPress={() => setOpen(false)}>
          <Trans id="composer.copy.dismiss">Dismiss</Trans>
        </Button>
      </div>
    </Banner>
  );
}

function Unreachable({ names }: { names: string }) {
  return (
    <span data-testid="copy-dropped">
      <Trans id="composer.copy.dropped">
        Not copied, because they are turned off or disconnected: {names}.
      </Trans>
    </span>
  );
}

function LockedNote() {
  return (
    <p data-testid="edit-locked" className="text-sm text-text-muted">
      <Trans id="composer.edit.locked">
        Files, parts, the link card, the post type and some settings cannot be changed on a published post.
        Duplicate the post to change them.
      </Trans>
    </p>
  );
}

// Why a post that is out everywhere takes no writing.
function PostOutNote({ targets }: { targets: readonly Target[] }) {
  const sending = targets.some(isSending);
  const stuck = targets.some(isStuck);
  return (
    <p data-testid="post-out" className="text-sm text-text-muted">
      {stuck ? (
        <Trans id="composer.out.post_decide">
          The last change to a channel of this post needs a decision.{" "}
          <Link to=".." relative="path" className="link-alone">
            Settle it on the post
          </Link>
          .
        </Trans>
      ) : sending ? (
        <Trans id="composer.out.post_sending">
          A change to this post is being sent. You can edit it again when that ends.
        </Trans>
      ) : (
        <Trans id="composer.out.post_fixed">
          This post is out, and it cannot be changed from here. Duplicate the post to write a new one.
        </Trans>
      )}
    </p>
  );
}

// What "Publish now" sent. Until it is out its fields take no writing: a change saved then would not be the one sent.
function useSending(targets: readonly Target[], onRefresh: () => Promise<void>) {
  const [sent, setSent] = useState<Sent>(null);
  const going = sent !== null && isOnItsWay(targets, sent.ids);
  useReadWhile(going, () => void onRefresh());
  return { sent, setSent, going };
}

function GoingNote({ started }: { started: boolean }) {
  return (
    <p data-testid="post-going" className="text-sm text-text-muted">
      {started ? (
        <Trans id="composer.going.started">This post is being sent, so it cannot be changed now.</Trans>
      ) : (
        <Trans id="composer.going.queued">
          This post is on its way, so it cannot be changed now. Press Undo to write on.
        </Trans>
      )}
    </p>
  );
}

interface NotesProps {
  workspace: string;
  canEdit: boolean;
  targets: readonly Target[];
  roads: ReturnType<typeof useRoads>;
  sending: ReturnType<typeof useSending>;
}

// Why some or all of the writing is closed to a person who may edit.
function WritingNotes({ workspace, canEdit, targets, roads, sending }: NotesProps) {
  const done = roads.out && !roads.editing;
  if (!canEdit) return null;
  return (
    <>
      {roads.editing ? <LockedNote /> : null}
      {done ? <PostOutNote targets={targets} /> : null}
      {roads.held ? <HeldNote workspace={workspace} request={roads.held} /> : null}
      {sending.going && !done && roads.held === null ? (
        <GoingNote started={sending.sent?.started === true} />
      ) : null}
    </>
  );
}

// A save takes a waiting edit back, so while one waits nothing is written here.
function HeldNote({ workspace, request }: { workspace: string; request: string }) {
  return (
    <p data-testid="post-held" className="text-sm text-text-muted">
      <Trans id="composer.held.edit">
        A change to this post waits for approval. To write on, wait for the decision or withdraw the request.{" "}
        <Link to={`/w/${workspace}/approvals/${request}`} className="link-alone">
          See where the request stands
        </Link>
        .
      </Trans>
    </p>
  );
}

interface ChannelsOf {
  targets: readonly Target[];
  nameOf: (id: string) => string;
}

const namesOf = ({ nameOf }: ChannelsOf, picked: readonly Target[]) =>
  nameList([...new Set(picked.map((one) => nameOf(one.channel_id)))]);

function EditChannels(props: ChannelsOf) {
  const names = namesOf(
    props,
    props.targets.filter((one) => one.published_at !== null && one.actions.includes("edit")),
  );
  return (
    <p data-testid="edit-channels" className="text-sm text-text-muted">
      <Trans id="composer.edit.channels">The change goes to: {names}.</Trans>
    </p>
  );
}

function PublishChannels(props: ChannelsOf) {
  const names = namesOf(
    props,
    props.targets.filter((one) => one.published_at === null),
  );
  return (
    <p data-testid="publish-channels" className="text-sm text-text-muted">
      <Trans id="composer.publish.channels">Scheduling and publishing are for: {names}.</Trans>
    </p>
  );
}

function NotRepeated({ names }: { names: string }) {
  return (
    <span data-testid="copy-not-repeated">
      <Trans id="composer.copy.not_repeated">
        Not copied, because they have the post, may have it, or will get it: {names}.
      </Trans>
    </span>
  );
}

function CopyFailure({ error }: { error: ApiError }) {
  return <ErrorPanel error={error} what={<Trans id="composer.copy.what">We could not make a copy</Trans>} />;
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
  const warnings = useMemo(
    () => [
      ...hashtagWarningsOf(shown, channels.providerOf),
      ...stillWarningsOf(shown, channels.providerOf, facts),
    ],
    [shown, channels, facts],
  );
  return { issues, warnings };
}

// The document, its saves, the values of the variables and what the text as it will be sent is checked against.
function useComposerState(args: {
  workspace: string;
  initial: Initial;
  canEdit: boolean;
  targets: readonly Target[];
  waiting: string | null;
  channels: Channels;
  onCreated: (id: string) => void;
  onRefresh: () => void;
}) {
  const [refused, setRefused] = useState<Issue[]>([]);
  const { values, reread } = useVariables(args.workspace);
  const draft = useDraft({ ...args, values });
  const checks = useChecks(args.workspace, draft.doc, values, args.channels);
  const held = useHeldLinks();
  // A channel that is out for good has nothing left to fix.
  const out = outKeys(args.targets);
  const issues = [...checks.issues, ...heldIssues(draft.doc, held.links)].filter(
    (one) => !out.has(one.variant),
  );
  const changeDoc = (next: Doc) => {
    draft.setDoc(next);
    setRefused([]);
  };
  const updateDoc = (change: (now: Doc) => Doc) => {
    draft.setDoc(change);
    setRefused([]);
  };
  const copy = useDuplicate(args.workspace, draft.doc, args.initial.postId);
  return {
    ...draft,
    ...checks,
    issues,
    held,
    copy,
    values,
    reread,
    refused,
    setRefused,
    changeDoc,
    updateDoc,
  };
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
  onRefresh: () => Promise<void>;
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
    waiting: approval.waitingEdit,
    channels,
    onCreated,
    onRefresh,
  });
  const { doc, setDoc, saver, roads, values, copy } = state;
  const view = useFields(doc, saver, setDoc);
  const { issues } = state;
  // Every channel having the post with no edit listed leaves nothing to write or to press.
  const mayWrite = canEdit && (!roads.out || roads.editing) && roads.held === null;
  const sending = useSending(targets, onRefresh);
  return (
    <VariablesProvider value={values}>
      <div className="flex flex-col gap-6">
        <ReadOnlyNote reason={reason} />
        <DroppedNote nameOf={channels.nameOf} />
        <WritingNotes {...{ canEdit, targets, roads, sending }} workspace={workspace.id} />
        <EditLocked value={roads.editing}>
          <HeldLinks value={state.held}>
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
              issues={issues}
              warnings={state.warnings}
              onChanged={state.reread}
              readOnly={!mayWrite || sending.going}
            />
          </HeldLinks>
        </EditLocked>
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
          issues={issues}
          canEdit={mayWrite}
          sending={sending}
          edit={{ listed: roads.editing, both: roads.both, onSent: state.edited }}
          actions={{ onIssues: state.setRefused, onDuplicate: copy.duplicate, onRefresh }}
        />
      </div>
    </VariablesProvider>
  );
}

// What a send asks of the saver: the words saved first, their version, and the choice when someone else saved.
const heldBy = (saver: ReturnType<typeof useSaver>) => ({
  saveNow: saver.saveNow,
  version: saver.currentVersion,
  onStale: saver.conflicted,
});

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
  sending,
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
  sending: ReturnType<typeof useSending>;
  /** Whether a channel takes an edit now, and whether other channels are still to go. */
  edit: { listed: boolean; both: boolean; onSent: (answer: EditAnswer) => void };
  actions: { onIssues: (issues: Issue[]) => void; onDuplicate: () => void; onRefresh: () => Promise<void> };
}) {
  return (
    <>
      <SaveIndicator state={saver.state} savedAt={saver.savedAt} online={saver.online} />
      {canEdit && edit.both ? <EditChannels targets={targets} nameOf={channels.nameOf} /> : null}
      {/* Stays while a sent change is on its way, so its answer is not taken off the page. */}
      {saver.postId && isLive(targets) ? (
        <EditBar
          offered={canEdit && edit.listed}
          workspace={workspace}
          postId={saver.postId}
          doc={doc}
          loaded={JSON.parse(saver.savedJson()) as Doc}
          targets={targets}
          issues={issues}
          online={saver.online}
          version={saver.currentVersion}
          unsaved={edit.both && saver.state !== "saved"}
          onSent={edit.onSent}
          onDuplicate={actions.onDuplicate}
          onReload={() => window.location.reload()}
        />
      ) : null}
      {canEdit && edit.both ? <PublishChannels targets={targets} nameOf={channels.nameOf} /> : null}
      {saver.postId && !isLive(targets) && !sending.going ? (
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
      {canEdit && (!edit.listed || edit.both) ? (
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
          {...heldBy(saver)}
          onIssues={actions.onIssues}
          onEdit={actions.onRefresh}
          onDuplicate={actions.onDuplicate}
          onChanged={actions.onRefresh}
          {...sending}
        />
      ) : null}
    </>
  );
}
