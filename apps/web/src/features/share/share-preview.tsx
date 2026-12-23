import { Trans, useLingui } from "@lingui/react/macro";
import { type SharePreview, sharePreview } from "@shoutory/core/portal/share-view";
import { useCallback, useEffect, useState } from "react";
import { z } from "zod";
import { useActions } from "../../auth/auth-frame";
import { ApiError, request } from "../../http/client";
import { OfflineBanner } from "../../shell/offline-banner";
import { BrandMark } from "../../ui/brand";
import { Button } from "../../ui/button";
import { CopyNote } from "../../ui/copy-note";
import { DirText } from "../../ui/dir-text";
import { ErrorPanel } from "../../ui/error-panel";
import { LoadingStatus } from "../../ui/loading-status";
import { LocalizedDateTime } from "../../ui/localized";
import { TextArea } from "../../ui/text-area";
import { NoAltText } from "../approval/request/variant-card";
import { Tokens } from "../portal/portal-comments";
import { ShownCard, ShownWarning } from "../portal/shown-extras";
import { ShareGate } from "./share-gate";
import { useShareOpen } from "./use-share-open";

const PREVIEW = "/api/share/preview";
const stored = z.object({ stored: z.boolean() });
const thumbPath = (media: string) => `/api/share/media/${media}/thumb`;

type Variant = SharePreview["variants"][number];

function VariantBlock({ variant }: { variant: Variant }) {
  const { schedule } = variant;
  return (
    <section className="flex flex-col gap-3 rounded-md border border-border p-4" data-testid="share-variant">
      <h2 className="font-heading text-lg">
        <DirText>{variant.channel_name}</DirText>
      </h2>
      {schedule === null ? null : (
        <p className="text-sm text-text-muted">
          <Trans id="share.preview.planned">Planned for</Trans>{" "}
          <LocalizedDateTime value={new Date(schedule.due_at)} timeZone={schedule.due_tz} />
        </p>
      )}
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
          <img
            src={thumbPath(medium.media_id)}
            alt={medium.alt_text ?? ""}
            width={320}
            height={240}
            loading="lazy"
            decoding="async"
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
    </section>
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
  return (
    <ErrorPanel
      focusOnMount
      error={error}
      what={<Trans id="share.comment.failed.what">We could not send your comment</Trans>}
      meaning={
        <Trans id="share.comment.failed.meaning">
          The link may have ended, or a comment was already sent. Nothing was changed.
        </Trans>
      }
    />
  );
}

function CommentBox({ onSent }: { onSent: () => void }) {
  const { t } = useLingui();
  const [body, setBody] = useState("");
  const actions = useActions();
  const send = () =>
    actions.run("comment", async () => {
      await request(stored, `${PREVIEW}/comment`, { method: "POST", body: { body: body.trim() } });
      onSent();
    });
  return (
    <div className="flex flex-col gap-3">
      <p>
        <Trans id="share.comment.once">You can leave one comment on this post.</Trans>
      </p>
      <TextArea
        label={t({ id: "share.comment.label", message: "Your comment" })}
        testId="share-comment-body"
        value={body}
        onChange={setBody}
        rows={3}
      />
      <div>
        <Button
          data-testid="share-comment-send"
          busy={actions.busy !== null}
          aria-disabled={body.trim() === "" || actions.busy !== null || !actions.online}
          onPress={() => void send()}
        >
          <Trans id="share.comment.send">Send comment</Trans>
        </Button>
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
  const [thanked, setThanked] = useState(false);
  if (thanked) {
    return (
      <p role="status" data-testid="share-comment-sent">
        <Trans id="share.comment.sent">Your comment was sent. Thank you.</Trans>
      </p>
    );
  }
  if (!canComment) {
    return (
      <p role="status" data-testid="share-comment-closed">
        <Trans id="share.comment.closed">A comment was already sent through this link.</Trans>
      </p>
    );
  }
  return <CommentBox onSent={() => setThanked(true)} />;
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
