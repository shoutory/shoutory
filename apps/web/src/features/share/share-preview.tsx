import { Trans, useLingui } from "@lingui/react/macro";
import { type SharePreview, sharePreview } from "@shoutory/core/portal/share-view";
import { useCallback, useEffect, useState } from "react";
import { z } from "zod";
import { useActions } from "../../auth/auth-frame";
import { ApiError, outcomeUnknown, request } from "../../http/client";
import { OfflineBanner } from "../../shell/offline-banner";
import { BrandMark } from "../../ui/brand";
import { Button } from "../../ui/button";
import { Card } from "../../ui/card";
import { CopyNote } from "../../ui/copy-note";
import { DirText } from "../../ui/dir-text";
import { ErrorPanel } from "../../ui/error-panel";
import { LoadingStatus } from "../../ui/loading-status";
import { LocalizedDateTime } from "../../ui/localized";
import { MediaStill, UnshownBox } from "../../ui/media-still";
import { TextArea } from "../../ui/text-area";
import { TextField } from "../../ui/text-field";
import { COMMENT_UNCONFIRMED } from "../../ui/unconfirmed";
import { NoAltText } from "../approval/request/variant-card";
import { Tokens } from "../portal/portal-comments";
import { ShownCard, ShownSettings, ShownWarning } from "../portal/shown-extras";
import { ShareGate } from "./share-gate";
import { useShareOpen } from "./use-share-open";

const PREVIEW = "/api/share/preview";
const MAX_COMMENT = 2000;
const stored = z.object({ stored: z.boolean() });
const thumbPath = (media: string) => `/api/share/media/${media}/thumb`;

type Variant = SharePreview["variants"][number];

/** A post that is out says when it went, never when it was meant to. */
function When({ variant: { schedule, published_at } }: { variant: Variant }) {
  const at = published_at ?? schedule?.due_at;
  if (at === undefined) return null;
  return (
    <p className="text-sm text-text-muted">
      {published_at === null ? (
        <Trans id="share.preview.planned">Planned for</Trans>
      ) : (
        <Trans id="share.preview.published">Published on</Trans>
      )}{" "}
      {/* A post published at once names no zone, so the reader's own is used. */}
      <LocalizedDateTime value={new Date(at)} {...(schedule ? { timeZone: schedule.due_tz } : {})} />
    </p>
  );
}

function VariantBlock({ variant }: { variant: Variant }) {
  return (
    <Card as="section" className="flex flex-col gap-3" data-testid="share-variant">
      <h2 className="font-heading text-lg">
        <DirText>{variant.channel_name}</DirText>
      </h2>
      <When variant={variant} />
      <ShownWarning warning={variant.warning} sensitive={variant.sensitive} />
      <div dir="auto" className="whitespace-pre-wrap text-md">
        <Tokens tokens={variant.text} />
      </div>
      {variant.parts.map((part, at) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: parts are an ordered list without identity
        <div key={at} dir="auto" className="whitespace-pre-wrap border-s-2 border-border ps-3 text-md">
          <Tokens tokens={part.text} />
        </div>
      ))}
      {variant.media.map((medium) => (
        <div key={medium.media_id} className="flex flex-col gap-1">
          <MediaStill
            thumb={thumbPath(medium.media_id)}
            video={`/api/share/media/${medium.media_id}/stripped`}
            alt={medium.alt_text ?? ""}
            gone={<UnshownBox alt={medium.alt_text} />}
            width={320}
            height={240}
            className="max-w-full rounded-md object-contain"
          />
          {medium.alt_text ? null : <NoAltText />}
          {medium.copy ? (
            <CopyNote
              href={
                medium.copy.ready ? `/api/share/media/${medium.media_id}/${medium.copy.profile}` : undefined
              }
            />
          ) : null}
        </div>
      ))}
      <ShownCard card={variant.card} imageSrc={thumbPath} />
      <ShownSettings settings={variant.settings} />
    </Card>
  );
}

function CommentFailure({ error }: { error: ApiError }) {
  if (error.code === "too_many_requests")
    return (
      <ErrorPanel
        focusOnMount
        error={error}
        what={<Trans id="share.comment.limit.what">Too many tries</Trans>}
        meaning={<Trans id="share.comment.limit.meaning">Wait a while, then try again.</Trans>}
      />
    );
  if (outcomeUnknown(error)) return <ErrorPanel focusOnMount error={error} {...COMMENT_UNCONFIRMED} />;
  return (
    <ErrorPanel
      focusOnMount
      error={error}
      what={<Trans id="share.comment.failed.what">We could not send your comment</Trans>}
      meaning={
        <Trans id="share.comment.failed.meaning">
          The link may have ended, or it cannot take more comments for now. Nothing was changed.
        </Trans>
      }
    />
  );
}

// The name stays after a send, so a second comment needs only its words.
function useCommentForm() {
  const [name, setName] = useState("");
  const [body, setBody] = useState("");
  const [sent, setSent] = useState(false);
  const actions = useActions();
  const ready = name.trim() !== "" && body.trim() !== "" && actions.busy === null && actions.online;
  const send = () =>
    actions.run("comment", async () => {
      if (!ready) return;
      setSent(false);
      const typed = { name: name.trim(), body: body.trim() };
      await request(stored, `${PREVIEW}/comment`, { method: "POST", body: typed });
      setBody("");
      setSent(true);
    });
  const empty = name.trim() === "" || body.trim() === "";
  return { name, setName, body, setBody, sent, ready, empty, send, actions };
}

function CommentBox() {
  const { t } = useLingui();
  const form = useCommentForm();
  const { actions } = form;
  const heldWords = (offline: boolean, empty: boolean) => {
    if (offline)
      return { reason: t({ id: "auth.offline", message: "You are offline. This needs the server." }) };
    const words = t({ id: "share.comment.need_words", message: "Write your name and your comment first." });
    return empty ? { reason: words } : {};
  };
  return (
    <div className="flex flex-col gap-3">
      <TextField
        label={t({ id: "share.comment.name", message: "Your name" })}
        testId="share-comment-name"
        value={form.name}
        onChange={form.setName}
        maxLength={80}
      />
      <TextArea
        label={t({ id: "share.comment.label", message: "Your comment" })}
        testId="share-comment-body"
        value={form.body}
        onChange={form.setBody}
        rows={3}
        maxLength={MAX_COMMENT}
      />
      <div>
        <Button
          rank="primary"
          data-testid="share-comment-send"
          busy={actions.busy !== null}
          aria-disabled={!form.ready}
          {...heldWords(!actions.online, form.empty)}
          onPress={() => void form.send()}
        >
          <Trans id="share.comment.send">Send comment</Trans>
        </Button>
      </div>
      <div role="status">
        {form.sent ? (
          <p data-testid="share-comment-sent">
            <Trans id="share.comment.sent">Your comment was sent. Thank you.</Trans>
          </p>
        ) : null}
      </div>
      {actions.failure ? <CommentFailure error={actions.failure} /> : null}
    </div>
  );
}

function usePreview(onEnded: () => void) {
  const [view, setView] = useState<SharePreview | null>(null);
  const [failed, setFailed] = useState(false);
  const [version, setVersion] = useState(0);
  useEffect(() => {
    let current = true;
    void version;
    request(sharePreview, PREVIEW).then(
      (answer) => current && setView(answer),
      (error: unknown) => {
        if (!(error instanceof ApiError)) throw error;
        if (!current) return;
        if (error.state === "session_expired") onEnded();
        else setFailed(true);
      },
    );
    return () => {
      current = false;
    };
  }, [version, onEnded]);
  const reload = () => {
    setView(null);
    setFailed(false);
    setVersion((now) => now + 1);
  };
  return { view, failed, reload };
}

function Comment({ canComment }: { canComment: boolean }) {
  if (!canComment) {
    return (
      <p role="status" data-testid="share-comment-closed">
        <Trans id="share.comment.closed">This link cannot take more comments for now.</Trans>
      </p>
    );
  }
  return <CommentBox />;
}

function Screen({ onEnded }: { onEnded: () => void }) {
  const { view, failed, reload } = usePreview(onEnded);
  return (
    <main id="main" className="mx-auto flex w-full max-w-3xl flex-col gap-5 px-5 py-8">
      <OfflineBanner />
      <BrandMark fallback="Shoutory" />
      <h1 className="font-heading text-2xl">
        <Trans id="share.heading.preview">A post to read</Trans>
      </h1>
      {failed ? (
        <div className="flex flex-col gap-3" role="alert">
          <p>
            <Trans id="share.failed">We could not load this page. Try again.</Trans>
          </p>
          <div>
            <Button onPress={reload}>
              <Trans id="share.retry">Try again</Trans>
            </Button>
          </div>
        </div>
      ) : view === null ? (
        <LoadingStatus shape="detail" label={<Trans id="system.loading">Loading</Trans>} retry={reload} />
      ) : (
        <>
          {view.variants.map((variant) => (
            <VariantBlock key={variant.ref} variant={variant} />
          ))}
          <Comment canComment={view.can_comment} />
        </>
      )}
    </main>
  );
}

export function SharePreviewPage() {
  const probe = useCallback(() => request(sharePreview, PREVIEW), []);
  const share = useShareOpen("preview", probe);
  const { setPhase } = share;
  const ended = useCallback(() => setPhase("dead"), [setPhase]);
  return (
    <ShareGate share={share} kind="preview">
      <Screen onEnded={ended} />
    </ShareGate>
  );
}
