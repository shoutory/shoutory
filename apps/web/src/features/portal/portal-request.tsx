import { Trans, useLingui } from "@lingui/react/macro";
import { decideAnswer, undoAnswer } from "@shoutory/core/approval/view-model";
import { portalRequest } from "@shoutory/core/portal/view-model";
import { useEffect, useRef, useState } from "react";
import { Link, useParams } from "react-router";
import { useActions } from "../../auth/auth-frame";
import { request } from "../../http/client";
import { Banner } from "../../ui/banner";
import { Button } from "../../ui/button";
import { Card } from "../../ui/card";
import { CopyNote } from "../../ui/copy-note";
import { DirText, isolate } from "../../ui/dir-text";
import { ErrorPanel } from "../../ui/error-panel";
import { LoadingStatus } from "../../ui/loading-status";
import { MediaStill, UnshownBox } from "../../ui/media-still";
import { TextArea } from "../../ui/text-area";
import { NoAltText } from "../approval/request/variant-card";
import { CommentComposer, CommentThread, Tokens } from "./portal-comments";
import {
  type CommentPage,
  type RequestView,
  readComments,
  readOne,
  requestPath,
  thumbPath,
  useDates,
  usePortalLoad,
  type Variant,
  videoPath,
} from "./portal-data";
import { IdentityDialog, OwnPost, refusalCopy } from "./portal-decide";
import { Hold, type HoldAnswers, HoldResult, SendState } from "./portal-hold";
import { PortalFailure, usePortal } from "./portal-shell";
import { ShownCard, ShownSettings, ShownWarning } from "./shown-extras";

// One post in plain words, what the client can do with it now, and the talk about it.
type Notice = "approved" | "changes" | "undone" | "withdrawn";

function Schedule({ variant }: { variant: Variant }) {
  const { inZone } = useDates();
  const channel = isolate(variant.channel.display_name);
  const { send, schedule } = variant;
  const when = schedule && { ...inZone(schedule.due_at, schedule.due_tz), zone: schedule.due_tz };
  if (send === null || send === "waiting") {
    if (!when) return null;
    const { date, time, zone } = when;
    return (
      <p className="text-sm text-text-muted">
        <Trans id="portal.request.goes_to">
          This will go to {channel} on {date} at {time}, {zone}
        </Trans>
      </p>
    );
  }
  return (
    <div className="flex flex-col gap-1">
      <p className="text-sm font-medium">
        <SendState send={send} />
      </p>
      {when ? <Planned channel={channel} {...when} /> : null}
    </div>
  );
}

function Planned({ channel, date, time, zone }: Record<"channel" | "date" | "time" | "zone", string>) {
  return (
    <p className="text-sm text-text-muted">
      <Trans id="portal.request.planned">
        It was planned for {channel} on {date} at {time}, {zone}
      </Trans>
    </p>
  );
}

function VariantBlock({ variant }: { variant: Variant }) {
  return (
    <Card as="section" className="flex flex-col gap-3" data-testid="portal-variant">
      <h2 className="font-heading text-lg">
        <DirText>{variant.channel.display_name}</DirText>
      </h2>
      <Schedule variant={variant} />
      <ShownWarning warning={variant.warning} sensitive={variant.sensitive} />
      <div data-variant-text={variant.ref} dir="auto" className="whitespace-pre-wrap text-md">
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
            video={videoPath(medium.media_id)}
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
                medium.copy.ready ? `/api/portal/media/${medium.media_id}/${medium.copy.profile}` : undefined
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

function SeenRow({ one }: { one: RequestView["decisions"][number] }) {
  const { both } = useDates();
  const date = both(one.decided_at);
  const asked = one.comment ?? "";
  return (
    <li>
      {one.decision === "approve" ? (
        <Trans id="portal.seen.approved">You approved this on {date}.</Trans>
      ) : (
        <Trans id="portal.seen.changes">
          You asked for changes on {date}: <q dir="auto">{asked}</q>
        </Trans>
      )}
    </li>
  );
}

function Why({ view }: { view: RequestView }) {
  const changed = view.stale || view.replaced;
  if (changed && view.decisions.length > 0) {
    return (
      <div data-testid="portal-reset-note">
        <Banner tone="attention">
          <Trans id="portal.why.reset">
            Reset because the text changed. Open the new review from your list to decide again.
          </Trans>
        </Banner>
      </div>
    );
  }
  if (changed) {
    return (
      <Banner tone="attention">
        <Trans id="portal.why.changed">
          This post changed after it was sent. Open the new review from your list.
        </Trans>
      </Banner>
    );
  }
  // With the hold on offer there is something left to do, and on hold the channels say where it stands.
  if (view.can_hold || view.held) return null;
  if (view.decide_reason === "already_decided" || view.decide_reason === "request_not_open") {
    return (
      <Banner tone="info">
        <Trans id="portal.why.decided">This post was already decided, so there is nothing more to do.</Trans>
      </Banner>
    );
  }
  if (view.decide_reason === "not_in_step" || view.decide_reason === "role_lost") {
    return (
      <Banner tone="info">
        <Trans id="portal.why.not_yours">This post is not waiting for you now.</Trans>
      </Banner>
    );
  }
  return null;
}

function Undo({ view, onDone }: { view: RequestView; onDone: (said: Notice) => void }) {
  const { time } = useDates();
  const actions = useActions();
  if (view.undo_until === null) {
    const approved = view.decisions.some((one) => one.decision === "approve");
    return approved && !view.can_hold && !view.held ? (
      <p className="text-sm text-text-muted">
        <Trans id="portal.undo.over">
          This approval can no longer be taken back: the 10 minutes passed, or the post is already being
          published.
        </Trans>
      </p>
    ) : null;
  }
  const until = time(view.undo_until);
  return (
    <div className="flex flex-col gap-3">
      <p className="text-sm">
        <Trans id="portal.undo.until">You can take this approval back until {until}.</Trans>
      </p>
      <div>
        <Button
          data-testid="portal-undo"
          busy={actions.busy !== null}
          aria-disabled={actions.busy !== null || !actions.online}
          onPress={() =>
            void actions.run("undo", async () => {
              const path = `${requestPath(view.request_id)}/undo`;
              const { state } = await request(undoAnswer, path, { method: "POST" });
              onDone(state === "withdrawn" ? "withdrawn" : "undone");
            })
          }
        >
          <Trans id="portal.undo.button">Undo approval</Trans>
        </Button>
      </div>
      {actions.failure ? (
        <ErrorPanel focusOnMount error={actions.failure} {...refusalCopy(actions.failure)} />
      ) : null}
    </div>
  );
}

function ChangesNote({
  value,
  onChange,
  missing,
}: {
  value: string;
  onChange: (value: string) => void;
  missing: boolean;
}) {
  const { t } = useLingui();
  const note = useRef<HTMLTextAreaElement>(null);
  // The note is asked for from the bar at the bottom of a phone, which may be far above it.
  useEffect(() => note.current?.focus(), []);
  return (
    // Room under the field, so that focusing it does not leave it behind the bar.
    <div className="flex scroll-mb-32 flex-col gap-2">
      <TextArea
        inputRef={note}
        label={t({ id: "portal.changes.label", message: "What should change?" })}
        testId="portal-changes-note"
        value={value}
        onChange={onChange}
        rows={4}
      />
      {missing ? (
        <p id="portal-changes-hint" className="text-sm text-text-muted">
          <Trans id="portal.changes.needs_note">Write what should change before you send it.</Trans>
        </p>
      ) : null}
    </div>
  );
}

// On a phone the two answers stay at the thumb while the post is read.
const DECIDE_BAR =
  "flex flex-wrap gap-3 max-md:sticky max-md:bottom-0 max-md:-mx-5 max-md:border-t max-md:border-border " +
  "max-md:bg-bg max-md:px-5 max-md:py-3";

function Decide({ view, onDecided }: { view: RequestView; onDecided: (notice: Notice) => void }) {
  const [mode, setMode] = useState<"approve" | "changes" | null>(null);
  const [note, setNote] = useState("");
  const [asking, setAsking] = useState(false);
  const noteMissing = mode === "changes" && note.trim() === "";
  const send = async (who: { name: string; email: string }) => {
    await request(decideAnswer, `${requestPath(view.request_id)}/decide`, {
      method: "POST",
      body:
        mode === "changes"
          ? { decision: "request_changes", note: note.trim(), ...who }
          : { decision: "approve", ...who },
    });
    onDecided(mode === "changes" ? "changes" : "approved");
  };
  return (
    <>
      {mode === "changes" ? <ChangesNote value={note} onChange={setNote} missing={noteMissing} /> : null}
      <div className={DECIDE_BAR} data-testid="portal-decide">
        <Button
          rank="primary"
          data-testid="portal-approve"
          onPress={() => {
            setMode("approve");
            setAsking(true);
          }}
        >
          <Trans id="portal.approve">Approve</Trans>
        </Button>
        <Button
          data-testid="portal-request-changes"
          aria-disabled={noteMissing}
          {...(noteMissing ? { "aria-describedby": "portal-changes-hint" } : {})}
          onPress={() => {
            if (mode === "changes") setAsking(true);
            else setMode("changes");
          }}
        >
          {mode === "changes" ? (
            <Trans id="portal.changes.send">Send request for changes</Trans>
          ) : (
            <Trans id="portal.changes.start">Request changes</Trans>
          )}
        </Button>
      </div>
      <IdentityDialog
        open={asking}
        title={
          mode === "changes" ? (
            <Trans id="portal.identity.title_changes">Send your request for changes</Trans>
          ) : (
            <Trans id="portal.identity.title_approve">Approve this post</Trans>
          )
        }
        confirm={<Trans id="portal.identity.confirm">Send</Trans>}
        onClose={() => setAsking(false)}
        onConfirm={send}
      />
    </>
  );
}

function Said({ notice }: { notice: Notice }) {
  const { shell } = usePortal();
  const agency = isolate(shell.workspace_name);
  return (
    <Banner tone="info">
      {notice === "approved" ? (
        <Trans id="portal.said.approved">Thank you. {agency} has been told.</Trans>
      ) : null}
      {notice === "changes" ? (
        <Trans id="portal.said.changes">Thank you. {agency} has your request for changes.</Trans>
      ) : null}
      {notice === "undone" ? (
        <Trans id="portal.said.undone">Your approval is withdrawn and the review starts again</Trans>
      ) : null}
      {notice === "withdrawn" ? (
        <Trans id="portal.said.withdrawn">
          Your approval is withdrawn. The post is a draft again and will not go out, and no new review starts.
        </Trans>
      ) : null}
    </Banner>
  );
}

function Loaded({
  view,
  reload,
  comments,
}: {
  view: RequestView;
  reload: () => void;
  comments: ReturnType<typeof usePortalLoad<CommentPage>>;
}) {
  const [notice, setNotice] = useState<Notice | null>(null);
  const [answers, setAnswers] = useState<HoldAnswers | null>(null);
  const settled = (next: Notice) => {
    setNotice(next);
    reload();
  };
  return (
    <>
      <Link to="/portal" className="self-start link">
        <Trans id="portal.back">Back to your list</Trans>
      </Link>
      <h1 className="font-heading text-2xl">
        <Trans id="portal.request.title">Review this post</Trans>
      </h1>
      {notice === null ? null : <Said notice={notice} />}
      <Why view={view} />
      {view.variants.map((variant) => (
        <VariantBlock key={variant.ref} variant={variant} />
      ))}
      {view.decisions.length > 0 ? (
        <ul className="flex flex-col gap-2" data-testid="portal-decisions">
          {view.decisions.map((one) => (
            <SeenRow key={`${one.decided_at}-${one.decision}`} one={one} />
          ))}
        </ul>
      ) : null}
      <Undo view={view} onDone={settled} />
      {answers === null ? null : <HoldResult answers={answers} variants={view.variants} />}
      {view.can_hold ? (
        <Hold
          view={view}
          onHeld={(next) => {
            setNotice(null);
            setAnswers(next);
            reload();
          }}
          onClosed={reload}
        />
      ) : null}
      {view.can_decide ? <Decide view={view} onDecided={settled} /> : null}
      {view.decide_reason === "own_post" ? (
        <Banner tone="info">
          <OwnPost />
        </Banner>
      ) : null}
      <section className="flex flex-col gap-3">
        <h2 className="font-heading text-lg">
          <Trans id="portal.comments.title">Comments</Trans>
        </h2>
        {comments.state.status === "done" ? (
          <CommentThread requestId={view.request_id} first={comments.state.data} variants={view.variants} />
        ) : null}
        {comments.state.status === "failed" ? (
          <PortalFailure error={comments.state.error} onRetry={comments.reload} />
        ) : null}
        <CommentComposer requestId={view.request_id} variants={view.variants} onSent={comments.refresh} />
      </section>
    </>
  );
}

export function RequestPage() {
  const { request: id = "" } = useParams();
  const { state, reload, refresh } = usePortalLoad(() => readOne(portalRequest, requestPath(id)), id);
  const comments = usePortalLoad(() => readComments(id, null), id);
  if (state.status === "failed") {
    if (state.error.state === "not_found") {
      return (
        <section className="flex flex-col gap-3">
          <h1 className="font-heading text-2xl">
            <Trans id="portal.missing.title">This post is not on your list</Trans>
          </h1>
          <Link to="/portal" className="self-start link">
            <Trans id="portal.back">Back to your list</Trans>
          </Link>
        </section>
      );
    }
    return <PortalFailure error={state.error} onRetry={reload} />;
  }
  if (state.status === "loading" || comments.state.status === "loading") {
    // The post and its first comments come in as one piece, and the placeholder is a screen tall so the footer, which
    // sits below the post, is out of sight before and after.
    const again = () => {
      reload();
      comments.reload();
    };
    return (
      <LoadingStatus
        shape="detail"
        label={<Trans id="system.loading">Loading</Trans>}
        retry={again}
        reserve="min-h-dvh"
      />
    );
  }
  return <Loaded view={state.data} reload={refresh} comments={comments} />;
}
