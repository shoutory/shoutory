import { Trans, useLingui } from "@lingui/react/macro";
import { LINK_REL, type Token } from "@shoutory/core/portal/sanitize";
import type { PortalAnchor } from "@shoutory/core/portal/view-model";
import { useState } from "react";
import { z } from "zod";
import { useActions } from "../../auth/auth-frame";
import { request } from "../../http/client";
import { Button } from "../../ui/button";
import { DirText, isolate } from "../../ui/dir-text";
import { ErrorPanel } from "../../ui/error-panel";
import { keepPlace } from "../../ui/keep-place";
import { TextArea } from "../../ui/text-area";
import { selectedUnits } from "../comments/comment-compose";
import { pickAnchor } from "../comments/comment-data";
import { type Comment, type CommentPage, readComments, useDates, type Variant } from "./portal-data";
import { refusalCopy } from "./portal-decide";
import { usePortal } from "./portal-shell";

// What a link is, written out as text and anchors: tokens are rendered one by one, never parsed as markup.
export function Tokens({ tokens }: { tokens: readonly Token[] }) {
  return tokens.map((one, at) =>
    one.kind === "link" ? (
      // biome-ignore lint/suspicious/noArrayIndexKey: tokens have no identity but their place
      <a key={at} href={one.href} rel={LINK_REL} target="_blank" className="text-link underline">
        {one.text}
        <span className="sr-only">
          {" "}
          <Trans id="portal.link.new_tab">(opens in a new tab)</Trans>
        </span>
      </a>
    ) : (
      // biome-ignore lint/suspicious/noArrayIndexKey: tokens have no identity but their place
      <span key={at}>{one.text}</span>
    ),
  );
}

const textOf = (tokens: readonly Token[]) => tokens.map((one) => one.text).join("");
// Counting the picked range is done once, by the member comment code; the variant it asks for is only a carrier.
const CARRIER = { channel_id: "", locale: null } as const;

function Quote({ anchor, variants }: { anchor: PortalAnchor; variants: readonly Variant[] }) {
  const channel = variants[anchor.variant]?.channel.display_name;
  return (
    <p className="text-sm text-text-muted">
      {channel === undefined ? null : (
        <>
          <DirText>{channel}</DirText>:{" "}
        </>
      )}
      <q dir="auto">{anchor.quote}</q>
    </p>
  );
}

function CommentRow({ comment, variants }: { comment: Comment; variants: readonly Variant[] }) {
  const { shell } = usePortal();
  const { both } = useDates();
  const agency = isolate(shell.workspace_name);
  return (
    <li data-testid="portal-comment" className="flex flex-col gap-1 rounded-md border border-border p-3">
      <span className="text-sm text-text-muted">
        {comment.from_team ? (
          <Trans id="portal.comment.team">{agency} replied</Trans>
        ) : (
          <Trans id="portal.comment.you">You</Trans>
        )}
        {" · "}
        {both(comment.created_at)}
        {" · "}
        <Trans id="portal.comment.visible">Visible to client</Trans>
        {comment.edited ? (
          <>
            {" · "}
            <Trans id="portal.comment.edited">Edited</Trans>
          </>
        ) : null}
      </span>
      {comment.anchor === null ? null : <Quote anchor={comment.anchor} variants={variants} />}
      <p className="whitespace-pre-wrap" dir="auto">
        <Tokens tokens={comment.body} />
      </p>
    </li>
  );
}

// The first page the parent read and the pages the person asked for after it; a newer first page replaces them.
export function CommentThread({
  requestId,
  first,
  variants,
}: {
  requestId: string;
  first: CommentPage;
  variants: readonly Variant[];
}) {
  const actions = useActions();
  const [more, setMore] = useState<{ from: CommentPage; rows: Comment[]; next: string | null } | null>(null);
  const extra = more !== null && more.from === first ? more : null;
  const next = extra === null ? first.meta.next_cursor : extra.next;
  const showMore = () =>
    actions.run("more", async () => {
      if (next === null) return;
      const page = await readComments(requestId, next);
      setMore({ from: first, rows: [...(extra?.rows ?? []), ...page.data], next: page.meta.next_cursor });
    });
  return (
    <>
      <CommentList comments={[...first.data, ...(extra?.rows ?? [])]} variants={variants} />
      {next === null ? null : (
        <div ref={keepPlace} className="contents">
          <Button
            data-testid="portal-comments-more"
            busy={actions.busy !== null}
            aria-disabled={actions.busy !== null || !actions.online}
            onPress={() => void showMore()}
            className="self-start bg-surface text-text"
          >
            <Trans id="portal.comments.more">Show more</Trans>
          </Button>
        </div>
      )}
      {actions.failure ? (
        <ErrorPanel focusOnMount error={actions.failure} {...refusalCopy(actions.failure)} />
      ) : null}
    </>
  );
}

function CommentList({ comments, variants }: { comments: readonly Comment[]; variants: readonly Variant[] }) {
  const open = comments.filter((one) => !one.resolved);
  const closed = comments.filter((one) => one.resolved);
  const count = closed.length;
  return (
    <div className="flex flex-col gap-3">
      {comments.length === 0 ? (
        <p className="text-text-muted">
          <Trans id="portal.comments.none">No comments yet.</Trans>
        </p>
      ) : null}
      <ul className="flex flex-col gap-3">
        {open.map((one) => (
          <CommentRow key={one.id} comment={one} variants={variants} />
        ))}
      </ul>
      {closed.length === 0 ? null : (
        <details data-testid="portal-resolved">
          <summary className="min-h-6 pointer-coarse:min-h-11 cursor-pointer">
            <Trans id="portal.comments.resolved">Resolved ({count})</Trans>
          </summary>
          <ul className="mt-3 flex flex-col gap-3">
            {closed.map((one) => (
              <CommentRow key={one.id} comment={one} variants={variants} />
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}

// The words of the first text of the page the person selected, with the number of the variant they are in.
function pickSelection(variants: readonly Variant[]): PortalAnchor | "empty" | "not_draft" {
  for (const holder of document.querySelectorAll<HTMLElement>("[data-variant-text]")) {
    const units = selectedUnits(holder);
    const variant = variants[Number(holder.dataset.variantText)];
    if (units === null || variant === undefined) continue;
    if (!variant.text_is_draft) return "not_draft";
    const picked = pickAnchor(textOf(variant.text), units[0], units[1], CARRIER);
    if (picked.kind !== "anchor") return "empty";
    const { start, end, quote } = picked.anchor;
    return { variant: variant.ref, start, end, quote };
  }
  return "empty";
}

const made = z.object({ id: z.string() });

export function CommentComposer({
  requestId,
  variants,
  onSent,
}: {
  requestId: string;
  variants: readonly Variant[];
  onSent: () => void;
}) {
  const { t } = useLingui();
  const [body, setBody] = useState("");
  const [anchor, setAnchor] = useState<PortalAnchor | null>(null);
  const [note, setNote] = useState<"empty" | "not_draft" | null>(null);
  const actions = useActions();
  const pick = () => {
    const picked = pickSelection(variants);
    setNote(typeof picked === "string" ? picked : null);
    if (typeof picked !== "string") setAnchor(picked);
  };
  const send = () =>
    actions.run("comment", async () => {
      await request(made, `/api/portal/review/${requestId}/comments`, {
        method: "POST",
        body: { body: body.trim(), ...(anchor === null ? {} : { anchor }) },
      });
      setBody("");
      setAnchor(null);
      onSent();
    });
  return (
    <div className="flex flex-col gap-3">
      {anchor === null ? null : <Quote anchor={anchor} variants={variants} />}
      <TextArea
        label={t({ id: "portal.comment.label", message: "Your comment" })}
        testId="portal-comment-body"
        value={body}
        onChange={setBody}
        rows={3}
      />
      <div className="flex flex-wrap gap-3">
        <Button
          data-testid="portal-comment-send"
          busy={actions.busy !== null}
          aria-disabled={body.trim() === "" || actions.busy !== null || !actions.online}
          onPress={() => void send()}
        >
          <Trans id="portal.comment.send">Send comment</Trans>
        </Button>
        <Button data-testid="portal-comment-selection" onPress={pick} className="bg-surface text-text">
          <Trans id="portal.comment.on_selection">Comment on the selected words</Trans>
        </Button>
        {anchor === null ? null : (
          <Button onPress={() => setAnchor(null)} className="bg-surface text-text">
            <Trans id="portal.comment.clear">Comment on the whole post</Trans>
          </Button>
        )}
      </div>
      {note === null ? null : (
        <p role="status" className="text-sm">
          {note === "empty" ? (
            <Trans id="portal.comment.pick_empty">
              Select the words to comment on first, up to 500 characters, or comment on the whole post.
            </Trans>
          ) : (
            <Trans id="portal.comment.pick_not_draft">
              These words cannot be picked. Comment on the whole post.
            </Trans>
          )}
        </p>
      )}
      {actions.failure ? (
        <ErrorPanel focusOnMount error={actions.failure} {...refusalCopy(actions.failure)} />
      ) : null}
    </div>
  );
}
