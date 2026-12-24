import { Trans, useLingui } from "@lingui/react/macro";
import { type ReactNode, useState } from "react";
import { z } from "zod";
import { useLoad } from "../../account/use-load";
import { ApiError, request, requestPages } from "../../http/client";
import { useNeedsServer } from "../../shell/offline-banner";
import { useSharesWithClients } from "../../shell/shell-data";
import { Button } from "../../ui/button";
import { Choice, Choices } from "../../ui/choices";
import { Dialog } from "../../ui/dialog";
import { DirText } from "../../ui/dir-text";
import { ErrorPanel } from "../../ui/error-panel";
import { LoadingStatus } from "../../ui/loading-status";
import { openRequestWords } from "../posts/post-words";
import { CommentButton } from "./comment-compose";
import { type Comment, canApply, commentList, type Visibility } from "./comment-data";
import { OwnActions } from "./comment-own-actions";

// The comments of one post: anchored ones say where they stand against the text as it is now, a suggestion can be
// applied only where its quote still sits where it was written, and every change shows only after the server answered.
const done = z.looseObject({ version_no: z.number().optional() });
type Done = z.infer<typeof done>;

interface Place {
  workspace: string;
  postId: string;
  versionId: string;
}
type Name = "apply" | "resolve" | "visibility" | "edit" | "delete";
const BUSY = { "aria-disabled": true as const };

function useAct(place: Place, onDone: (name: Name, answer: Done) => void) {
  const [busy, setBusy] = useState<Name | null>(null);
  const [failure, setFailure] = useState<ApiError | null>(null);
  const act = async (
    name: Name,
    path: string,
    init: { method: string; body?: unknown; ifMatch?: boolean },
  ) => {
    setBusy(name);
    setFailure(null);
    try {
      const answer = await request(done, `/api/v1/workspaces/${place.workspace}/${path}`, {
        method: init.method,
        ...(init.body === undefined ? {} : { body: init.body }),
        ...(init.ifMatch ? { headers: { "If-Match": `"${place.versionId}"` } } : {}),
      });
      onDone(name, answer);
      return true;
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      setFailure(error);
      return false;
    } finally {
      setBusy(null);
    }
  };
  return { busy, failure, act };
}

function Standing({ comment }: { comment: Comment }) {
  if (comment.anchor_state === "text_changed") {
    return (
      <span data-testid="comment-text-changed" className="font-medium">
        <Trans id="comments.state.text_changed">Text changed</Trans>
      </span>
    );
  }
  if (comment.anchor_state === "moved") {
    return (
      <span data-testid="comment-moved">
        <Trans id="comments.state.moved">The text moved</Trans>
      </span>
    );
  }
  return null;
}

function Failure({ error }: { error: ApiError }) {
  const reason = error.details?.reason;
  let meaning: ReactNode = <Trans id="comments.act.failed.meaning">Nothing was changed. Try again.</Trans>;
  if (error.state === "forbidden") {
    meaning = <Trans id="comments.act.failed.forbidden">Only the author or an admin can do that.</Trans>;
  } else if (reason === "anchor_moved") {
    meaning = (
      <Trans id="comments.act.failed.moved">The text changed, so this suggestion cannot be applied.</Trans>
    );
  } else if (reason === "not_open_suggestion") {
    meaning = (
      <Trans id="comments.act.failed.closed">Someone already applied or resolved this suggestion.</Trans>
    );
  } else if (error.code === "precondition_failed") {
    meaning = (
      <Trans id="comments.act.failed.stale">The post changed since you opened it. Reload the page.</Trans>
    );
  }
  return (
    <ErrorPanel
      focusOnMount
      error={error}
      {...(openRequestWords(error) ?? {
        what: <Trans id="comments.act.failed.what">We could not do that</Trans>,
        meaning,
      })}
    />
  );
}

function ApplyButton({ comment, canEdit, busy, run }: ApplyProps) {
  const { t } = useLingui();
  const needsServer = useNeedsServer();
  let hold: Record<string, unknown> = needsServer;
  if (busy !== null) hold = BUSY;
  else if (!canEdit) {
    hold = {
      ...BUSY,
      reason: t({ id: "comments.apply.denied", message: "Only an editor can apply a suggestion." }),
    };
  }
  return (
    <Button
      data-testid="comment-apply"
      busy={busy === "apply"}
      {...hold}
      onPress={() => {
        if (busy === null && canEdit && canApply(comment)) run();
      }}
    >
      <Trans id="comments.apply">Apply this suggestion</Trans>
    </Button>
  );
}

interface ApplyProps {
  comment: Comment;
  canEdit: boolean;
  busy: Name | null;
  run: () => void;
}

// A visitor of a preview link types their own name, so it is shown as their claim and never as who they are.
function Visitor({ name }: { name: string | null }) {
  return (
    <span data-testid="comment-from-share">
      <Trans id="comments.from_share">From a preview link</Trans>
      {name === null ? null : (
        <>
          {" · "}
          <DirText>{name}</DirText> <Trans id="comments.name_unverified">(not verified)</Trans>
        </>
      )}
    </span>
  );
}

function VisibilityChip({ visibility }: { visibility: Visibility }) {
  return (
    <span data-testid="comment-chip">
      {visibility === "client" ? (
        <Trans id="comments.visibility.client">Visible to client</Trans>
      ) : (
        <Trans id="comments.visibility.team">Team only</Trans>
      )}
    </span>
  );
}

function VisibilityControl({
  value,
  busy,
  change,
}: {
  value: Visibility;
  busy: boolean;
  change: (next: Visibility) => void;
}) {
  const needsServer = useNeedsServer();
  const [asking, setAsking] = useState(false);
  const held = "reason" in needsServer ? needsServer.reason : null;
  return (
    <div data-testid="comment-visibility-control">
      <Choices
        label={<Trans id="comments.visibility.label">Who can see this comment</Trans>}
        value={value}
        held={busy || held !== null}
        onChange={(next) => {
          if (next === value) return;
          if (next === "client") setAsking(true);
          else change("team");
        }}
      >
        <Choice value="team">
          <Trans id="comments.visibility.team">Team only</Trans>
        </Choice>
        <Choice value="client">
          <Trans id="comments.visibility.client">Visible to client</Trans>
        </Choice>
      </Choices>
      {held === null ? null : (
        <p data-testid="comment-visibility-held" className="text-sm text-text-muted">
          {held}
        </p>
      )}
      <Dialog
        isOpen={asking}
        onOpenChange={setAsking}
        role="alertdialog"
        title={<Trans id="comments.visibility.confirm.title">Show this comment to the client?</Trans>}
      >
        <p>
          <Trans id="comments.visibility.confirm.impact">The client's reviewers will see this comment.</Trans>
        </p>
        <div className="flex flex-wrap justify-end gap-3">
          <Button data-testid="comment-visibility-cancel" onPress={() => setAsking(false)}>
            <Trans id="comments.visibility.confirm.cancel">Cancel</Trans>
          </Button>
          <Button
            data-testid="comment-visibility-confirm"
            onPress={() => {
              setAsking(false);
              change("client");
            }}
          >
            <Trans id="comments.visibility.confirm.ok">Show to the client</Trans>
          </Button>
        </div>
      </Dialog>
    </div>
  );
}

// The line under the words: who wrote it, who sees it and what became of it.
function Marks({ comment, withClients }: { comment: Comment; withClients: boolean }) {
  return (
    <p className="flex flex-wrap gap-x-3 text-sm text-text-muted">
      {comment.author_kind === "share" ? <Visitor name={comment.author_name} /> : null}
      {withClients ? <VisibilityChip visibility={comment.visibility} /> : null}
      {comment.resolved_at === null ? null : (
        <span data-testid="comment-resolved">
          <Trans id="comments.state.resolved">Resolved</Trans>
        </span>
      )}
      <Standing comment={comment} />
      {comment.edited_at === null ? null : (
        <span data-testid="comment-edited">
          <Trans id="comments.state.edited">Edited</Trans>
        </span>
      )}
    </p>
  );
}

function Item({ comment, place, canEdit, onDone }: ItemProps) {
  const needsServer = useNeedsServer();
  const withClients = useSharesWithClients(place.workspace);
  const { busy, failure, act } = useAct(place, onDone);
  const resolved = comment.resolved_at !== null;
  const base = `comments/${comment.id}`;
  return (
    <li
      data-testid="comment"
      data-visibility={comment.visibility}
      data-resolved={resolved}
      className="flex flex-col items-start gap-2 rounded-md border border-border px-5 py-4"
    >
      <p className="whitespace-pre-wrap">
        <DirText>{comment.body}</DirText>
      </p>
      <Marks comment={comment} withClients={withClients} />
      {comment.anchor === null ? null : (
        <p className="text-sm">
          <Trans id="comments.on_text">On:</Trans> <DirText>{comment.anchor.quote}</DirText>
        </p>
      )}
      {comment.suggestion === null ? null : (
        <div data-testid="comment-suggestion" className="flex flex-col items-start gap-2 text-sm">
          <p>
            <Trans id="comments.suggestion">Suggested text:</Trans>{" "}
            <DirText>{comment.suggestion.replacement}</DirText>
          </p>
          {comment.applied_version_id === null ? null : (
            <p data-testid="comment-applied">
              <Trans id="comments.state.applied">Applied as a new version</Trans>
            </p>
          )}
          {canApply(comment) ? (
            <ApplyButton
              comment={comment}
              canEdit={canEdit}
              busy={busy}
              run={() => void act("apply", `${base}/apply`, { method: "POST", ifMatch: true })}
            />
          ) : null}
        </div>
      )}
      <Button
        data-testid={resolved ? "comment-reopen" : "comment-resolve"}
        busy={busy === "resolve"}
        {...(busy === null ? needsServer : BUSY)}
        onPress={() => {
          if (busy === null)
            void act("resolve", `${base}/${resolved ? "reopen" : "resolve"}`, { method: "POST" });
        }}
      >
        {resolved ? <Trans id="comments.reopen">Reopen</Trans> : <Trans id="comments.resolve">Resolve</Trans>}
      </Button>
      {withClients && comment.can_change_visibility ? (
        <VisibilityControl
          value={comment.visibility}
          busy={busy !== null}
          change={(visibility) => void act("visibility", base, { method: "PATCH", body: { visibility } })}
        />
      ) : null}
      <OwnActions
        comment={comment}
        busy={busy !== null}
        save={(body) => act("edit", base, { method: "PATCH", body: { body } })}
        remove={() => void act("delete", base, { method: "DELETE" })}
      />
      {failure === null ? null : <Failure error={failure} />}
    </li>
  );
}

interface ItemProps {
  comment: Comment;
  place: Place;
  canEdit: boolean;
  onDone: (name: Name, answer: Done) => void;
}

// The list reads again whenever `stamp` changes and keeps its rows on screen until the new answer arrives.
function List({
  place,
  canEdit,
  stamp,
  onApplied,
}: {
  place: Place;
  canEdit: boolean;
  stamp: number;
  onApplied: (versionNo: number | undefined) => void;
}) {
  const path = `/api/v1/workspaces/${place.workspace}/posts/${place.postId}/comments`;
  const load = useLoad(commentList, path, stamp, requestPages);
  const onDone = (name: Name, answer: Done) => {
    if (name === "apply") onApplied(answer.version_no);
    load.refresh();
  };
  if (load.state.status === "failed") {
    return (
      <ErrorPanel
        error={load.state.error}
        what={<Trans id="comments.load.what">We could not load the comments</Trans>}
        meaning={
          load.state.error.state === "forbidden" ? (
            <Trans id="comments.load.forbidden">You do not have access to the comments of this post.</Trans>
          ) : (
            <Trans id="comments.load.meaning">Nothing was changed. Try again.</Trans>
          )
        }
        onRetry={load.reload}
      />
    );
  }
  if (load.state.status === "loading") {
    return (
      <LoadingStatus
        shape="rows"
        label={<Trans id="comments.loading">Loading comments</Trans>}
        retry={load.reload}
      />
    );
  }
  if (load.state.data.length === 0) {
    return (
      <p data-testid="comments-empty">
        <Trans id="comments.empty">No comments yet.</Trans>
      </p>
    );
  }
  return (
    <ul data-testid="comments-list" className="flex flex-col gap-3">
      {load.state.data.map((comment) => (
        <Item key={comment.id} comment={comment} place={place} canEdit={canEdit} onDone={onDone} />
      ))}
    </ul>
  );
}

/**
 * The comments of the post, with the box for a comment on the whole post. Applying a suggestion makes a new version, so
 * the post is read again, and the list is read again with it.
 */
export function CommentsPanel({
  workspace,
  postId,
  versionId,
  canEdit,
  stamp,
  onSent,
  onApplied,
}: {
  workspace: string;
  postId: string;
  versionId: string;
  canEdit: boolean;
  /** Changes whenever a comment was sent from anywhere on the page, so the list reads again. */
  stamp: number;
  onSent: () => void;
  onApplied: () => void;
}) {
  const place = { workspace, postId, versionId };
  const [savedAs, setSavedAs] = useState<number | null>(null);
  return (
    <section
      data-testid="comments"
      aria-labelledby="comments-title"
      className="flex flex-col items-start gap-3"
    >
      <h2 id="comments-title" className="font-heading text-lg">
        <Trans id="comments.title">Comments</Trans>
      </h2>
      <CommentButton
        testId="comment-whole-post"
        where={place}
        label={<Trans id="comments.whole_post">Comment on the whole post</Trans>}
        pick={() => null}
        onSent={onSent}
      />
      <p data-testid="comment-applied-note" role="status" className="font-medium">
        {savedAs === null ? null : (
          <Trans id="comments.applied.note">
            Saved as version {savedAs}. It will publish only once the post is scheduled again.
          </Trans>
        )}
      </p>
      <List
        place={place}
        canEdit={canEdit}
        stamp={stamp}
        onApplied={(versionNo) => {
          if (versionNo !== undefined) setSavedAs(versionNo);
          onApplied();
        }}
      />
    </section>
  );
}
