import { Trans, useLingui } from "@lingui/react/macro";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useParams, useSearchParams } from "react-router";
import { z } from "zod";
import { type Loaded, useLoad } from "../../account/use-load";
import { ApiError, request, requestPages } from "../../http/client";
import { ForbiddenPage, NotFoundPage } from "../../pages/system-pages";
import { useShellData, type Workspace } from "../../shell/shell-data";
import { ErrorPanel } from "../../ui/error-panel";
import { LoadingStatus } from "../../ui/loading-status";
import { channelSchema, RECONNECTABLE } from "../channels/channel-facts";
import { layersOf, withSignatureValues } from "./channel-layer";
import { Composer, type Initial, type Refs } from "./composer-body";
import {
  approvalOf,
  type Detail,
  type Doc,
  detailSchema,
  docOfDetail,
  EMPTY_DOC,
  isSending,
  isStuck,
  keptAsSent,
  outKeys,
  profileSchema,
  providerSchema,
  startingWhen,
  type Target,
  withChannels,
} from "./composer-data";

export const providerList = z.array(providerSchema);
const channelList = z.array(channelSchema);
const nobody = (): Promise<null> => Promise.resolve(null);
export const detailOrNone = z.nullable(detailSchema);

// A new post has nothing to read; the read of a saved one is repeated after each save to learn what it may do.
function useDetail(base: string, postId: string | undefined) {
  const read: (schema: z.ZodType<Detail | null>, path: string) => Promise<Detail | null> =
    postId === undefined ? nobody : request;
  return useLoad(detailOrNone, `${base}/posts/${postId ?? "new"}`, 0, read);
}

const SENDING_MS = 5000;

// While a change is being sent the page takes no writing, so the post is read again until the sending ends.
function useWhileSending(targets: readonly Target[], read: () => void) {
  const sending = targets.some((one) => isSending(one) && !isStuck(one));
  const latest = useRef(read);
  latest.current = read;
  useEffect(() => {
    if (!sending) return;
    const again = () => {
      if (!document.hidden) latest.current();
    };
    const timer = setInterval(again, SENDING_MS);
    document.addEventListener("visibilitychange", again);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", again);
    };
  }, [sending]);
}

function Failure({ error }: { error: ApiError }) {
  return (
    <ErrorPanel
      focusOnMount
      error={error}
      what={<Trans id="composer.load.what">We could not open the composer</Trans>}
    />
  );
}

function Loading() {
  return <LoadingStatus shape="form" label={<Trans id="system.loading">Loading</Trans>} />;
}

// A new post may start with one channel named in the address, only a connected channel of this workspace.
function startingDoc(refs: Refs, wanted: string | null): Doc {
  const named = refs.channels.find((channel) => channel.id === wanted?.toLowerCase());
  return named && !RECONNECTABLE.has(named.connection_state)
    ? withChannels(EMPTY_DOC, [named.id], layersOf(refs.channels))
    : EMPTY_DOC;
}

function useBoot(
  routeId: string | undefined,
  detail: Loaded<Detail | null>,
  refs: Refs | null,
  wanted: string | null,
  at: string | null,
) {
  const [boot, setBoot] = useState<Initial | null>(null);
  const known = useRef(routeId);
  const created = useRef<string | undefined>(undefined);
  // The page the composer made itself is the one it already shows; any other page starts the composer over.
  useEffect(() => {
    if (routeId === known.current) return;
    known.current = routeId;
    if (routeId !== undefined && routeId === created.current) return;
    created.current = undefined;
    setBoot(null);
  }, [routeId]);
  useEffect(() => {
    if (boot !== null || refs === null || detail.status !== "done") return;
    const data = detail.data;
    if (routeId === undefined && data === null) {
      const scheduleFrom = startingWhen(at, refs.zone, new Date());
      setBoot({
        postId: undefined,
        version: null,
        doc: startingDoc(refs, wanted),
        ...(scheduleFrom === undefined ? {} : { scheduleFrom }),
      });
    }
    if (routeId !== undefined && data?.id === routeId) {
      const doc = docOfDetail(data, layersOf(refs.channels));
      if (doc) {
        const kept = keptAsSent(doc, outKeys(data.targets));
        setBoot({ postId: routeId, version: data.current_version_id, doc: kept });
      }
    }
  }, [boot, routeId, detail, refs, wanted, at]);
  return {
    boot,
    markCreated: (id: string) => {
      created.current = id;
    },
  };
}

function useRefs(base: string) {
  const providers = useLoad(providerList, `${base}/providers`);
  const readChannels = useCallback(
    async (schema: z.ZodType<z.infer<typeof channelList>>, path: string) =>
      withSignatureValues(await requestPages(schema, path), base),
    [base],
  );
  const channels = useLoad(channelList, `${base}/channels?limit=100`, 0, readChannels);
  const profile = useLoad(profileSchema, base);
  const refs = useMemo<Refs | null>(
    () =>
      providers.state.status === "done" && channels.state.status === "done" && profile.state.status === "done"
        ? {
            providers: new Map(providers.state.data.map((one) => [one.id, one])),
            channels: channels.state.data,
            zone: profile.state.data.default_tz,
          }
        : null,
    [providers.state, channels.state, profile.state],
  );
  const failed = [providers.state, channels.state, profile.state].find((state) => state.status === "failed");
  return { refs, failed };
}

// The codes of the role decide what is offered; the server still decides every write.
function useMayEdit(workspace: Workspace) {
  const { t } = useLingui();
  const allowed = workspace.permissions.includes("posts.edit");
  const canEdit = allowed && !workspace.archived_at;
  const reason = allowed
    ? t({ id: "composer.readonly.archived", message: "View only: this workspace is archived." })
    : t({
        id: "composer.readonly.role",
        message: "View only: your role in this workspace cannot change posts.",
      });
  return { canEdit, reason: canEdit ? null : reason };
}

// A stored draft this page cannot read would otherwise be waited for without end.
function unreadable(detail: Loaded<Detail | null>, postId: string | undefined, boot: Initial | null) {
  if (boot || detail.status !== "done" || !detail.data || detail.data.id !== postId) return undefined;
  return docOfDetail(detail.data) ? undefined : new ApiError("invalid_response", 200);
}

function ComposerLoader({ workspace, postId }: { workspace: Workspace; postId: string | undefined }) {
  const base = `/api/v1/workspaces/${workspace.id}`;
  const { refs, failed } = useRefs(base);
  const { state: detail, refresh, poll } = useDetail(base, postId);
  const targets = detail.status === "done" && detail.data ? detail.data.targets : [];
  useWhileSending(targets, poll);
  const [query] = useSearchParams();
  const { boot, markCreated } = useBoot(postId, detail, refs, query.get("channel"), query.get("date"));
  const failure = failed ?? (detail.status === "failed" ? detail : undefined);
  const error = failure?.status === "failed" ? failure.error : unreadable(detail, postId, boot);
  const { canEdit, reason } = useMayEdit(workspace);
  if (error?.state === "forbidden") return <ForbiddenPage />;
  return (
    <>
      <h1 className="font-heading text-2xl">
        {postId === undefined ? (
          <Trans id="composer.title">New post</Trans>
        ) : (
          <Trans id="composer.edit.title">Edit post</Trans>
        )}
      </h1>
      {error ? <Failure error={error} /> : null}
      {boot && refs ? (
        <Composer
          workspace={workspace}
          refs={refs}
          initial={boot}
          onCreated={markCreated}
          onRefresh={refresh}
          targets={targets}
          approval={approvalOf(detail.status === "done" ? detail.data : null)}
          canEdit={canEdit}
          reason={reason}
        />
      ) : error ? null : (
        <Loading />
      )}
    </>
  );
}

export function ComposerPage() {
  const { ws, postId } = useParams();
  const data = useShellData();
  if ("error" in data) return null;
  const workspace = data.workspaces.find((candidate) => candidate.id === ws);
  return workspace ? <ComposerLoader workspace={workspace} postId={postId} /> : <NotFoundPage />;
}
