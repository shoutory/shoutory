import { Trans, useLingui } from "@lingui/react/macro";
import type { OperationState } from "@shoutory/core/ledger/states";
import { type ReactNode, type RefObject, useCallback, useEffect, useRef, useState } from "react";
import { Link, useParams } from "react-router";
import { readZone } from "../../account/prefs";
import { ApiError, request } from "../../http/client";
import { keyWords } from "../../i18n/reason-words";
import { ForbiddenPage, NotFoundPage } from "../../pages/system-pages";
import { useSignIn } from "../../session/use-sign-in";
import { isUnknownWorkspace, useCan, useCanEditPosts, useShellData } from "../../shell/shell-data";
import { Button } from "../../ui/button";
import { Card } from "../../ui/card";
import { DirText } from "../../ui/dir-text";
import { ErrorPanel } from "../../ui/error-panel";
import { LoadingStatus } from "../../ui/loading-status";
import { LocalizedDateTime, LocalizedNumber } from "../../ui/localized";
import { useSettingWords } from "../../ui/setting-words";
import { Media } from "../approval/request/variant-card";
import { ThroughApp } from "../approval/through-app";
import { dateOf } from "../channels/channel-facts";
import { SelectionComment } from "../comments/comment-compose";
import { CommentsPanel } from "../comments/comments-panel";
import { PostFiling } from "../labels/post-filing";
import { SharePreviewButton } from "../share-links/client-links";
import { SendAgain, TargetActions } from "./post-actions";
import { PostActivity } from "./post-activity";
import { DuplicateButton, type Place } from "./post-effects";
import {
  type Detail,
  detailSchema,
  evidenceLine,
  factsOfDetail,
  type HeadlineKey,
  hasEnded,
  headlineOf,
  permalinkOf,
  pollDelayMs,
  type Target,
  wordOf,
} from "./post-facts";
import { useAttemptWords } from "./post-labels";
import { type Names, useNames } from "./post-names";
import {
  EvidenceWords,
  HeadlineMeaning,
  HeadlineWord,
  HeldClientWords,
  HeldMediaWords,
  HeldQueueWords,
  HeldRestoreWords,
  LocaleTag,
  OverBudgetWords,
  PostLink,
  Summary,
  TargetLabel,
  TargetMeaning,
  UnscheduledMark,
  usePauseReason,
} from "./post-words";
import { RestoreAnswers } from "./restore-answers";

interface Ready {
  status: "ready";
  detail: Detail;
  reads: number;
  readAt: Date;
  refreshFailed: ApiError | null;
}
type DetailState = { status: "loading" } | { status: "failed"; error: ApiError } | Ready;

// Reads the post, and again every few seconds while something is moving and every minute otherwise. A tab that is hidden
// does not read, and reads at once when it shows again; a read never starts while another is running; a failed read keeps
// what is shown.
function usePostDetail(ws: string, postId: string) {
  const [state, setState] = useState<DetailState>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  const running = useRef(false);
  // The sign-in redirect follows the location, so it is kept in a ref: a new function each render must not re-arm a read.
  const signIn = useSignIn();
  const expiredRef = useRef(signIn);
  expiredRef.current = signIn;
  const path = `/api/v1/workspaces/${ws}/posts/${postId}`;

  const readOnce = useCallback(async () => {
    try {
      const detail = await request(detailSchema, path);
      setState((now) => ({
        status: "ready",
        detail,
        reads: (now.status === "ready" ? now.reads : 0) + 1,
        readAt: new Date(),
        refreshFailed: null,
      }));
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      if (error.state === "session_expired") return expiredRef.current();
      setState((now) =>
        now.status === "ready"
          ? { ...now, reads: now.reads + 1, refreshFailed: error }
          : { status: "failed", error },
      );
    }
  }, [path]);

  // A read asked for after an action that finds another running is kept, and runs as soon as that one ends.
  const again = useRef(false);
  const read = useCallback(
    async (afterAction = false) => {
      if (running.current) {
        again.current ||= afterAction;
        return;
      }
      running.current = true;
      try {
        do {
          again.current = false;
          await readOnce();
        } while (again.current);
      } finally {
        running.current = false;
      }
    },
    [readOnce],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: `attempt` is the retry counter.
  useEffect(() => {
    setState({ status: "loading" });
    void read();
  }, [read, attempt]);

  useReadAgain(state, read);

  return { state, refresh: () => void read(true), retry: () => setAttempt((now) => now + 1) };
}

// Arms the next read after each finished one, and reads at once when a hidden tab shows again.
function useReadAgain(state: DetailState, read: () => Promise<void>) {
  const ready = state.status === "ready";
  const targets = state.status === "ready" ? state.detail.targets : null;
  const reads = state.status === "ready" ? state.reads : 0;
  // biome-ignore lint/correctness/useExhaustiveDependencies: each finished read (`reads`) arms the next one.
  useEffect(() => {
    if (!ready || targets === null) return;
    const timer = setTimeout(
      () => {
        if (!document.hidden) void read();
      },
      pollDelayMs(targets, Date.now()),
    );
    const shown = () => {
      if (!document.hidden) void read();
    };
    document.addEventListener("visibilitychange", shown);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", shown);
    };
  }, [ready, reads, read]);
}

function formatValue(value: unknown): string | null {
  if (value === null) return null;
  return typeof value === "string" ? value : JSON.stringify(value);
}

function SettingValue({ name, value }: { name: string; value: unknown }) {
  const words = useSettingWords();
  const word = typeof value === "string" ? words.value(name, value) : undefined;
  if (word !== undefined) return word;
  if (value === true) return <Trans id="posts.settings.yes">Yes</Trans>;
  if (value === false) return <Trans id="posts.settings.no">No</Trans>;
  const shown = formatValue(value);
  return shown === null ? <Trans id="posts.settings.not_set">Not set</Trans> : <DirText>{shown}</DirText>;
}

// Every key the answer has, with its value: the stored settings already hold the channel's defaults.
function Settings({ settings }: { settings: Readonly<Record<string, unknown>> }) {
  const words = useSettingWords();
  const { t } = useLingui();
  const other = t({ id: "posts.setting.other", message: "Other setting" });
  const entries = Object.entries(settings);
  return (
    <div data-testid="target-settings" className="text-sm">
      <h4 className="font-medium">
        <Trans id="posts.settings.title">Settings</Trans>
      </h4>
      {entries.length === 0 ? (
        <p>
          <Trans id="posts.settings.none">No settings</Trans>
        </p>
      ) : (
        <dl className="grid grid-cols-[auto_1fr] gap-x-3">
          {entries.map(([key, value]) => (
            <div key={key} className="contents">
              <dt className="text-text-muted">{words.name(key) ?? other}</dt>
              <dd>
                <SettingValue name={key} value={value} />
              </dd>
            </div>
          ))}
        </dl>
      )}
    </div>
  );
}

// The attempts come newest first: once the operation is over, the newest is the one nothing retries.
function Attempts({ attempts, ended }: { attempts: NonNullable<Target["attempts"]>; ended: boolean }) {
  const wordsOf = useAttemptWords();
  return (
    <details data-testid="target-attempts" className="text-sm">
      <summary className="pointer-coarse:min-h-11">
        <Trans id="posts.attempts.title">Attempts</Trans>
      </summary>
      <ul className="flex flex-col gap-1 pt-2">
        {attempts.map((one, index) => {
          const started = dateOf(one.started_at);
          return (
            <li key={one.attempt_no} data-testid="attempt">
              <Trans id="posts.attempts.number">Attempt {one.attempt_no}</Trans>
              {": "}
              {wordsOf(one, ended && index === 0).join(" · ")}
              {started === null ? null : (
                <>
                  {" · "}
                  <LocalizedDateTime value={started} timeZone={readZone()} />
                </>
              )}
            </li>
          );
        })}
      </ul>
    </details>
  );
}

function TargetTimes({ target }: { target: Target }) {
  const published = dateOf(target.published_at);
  const due = dateOf(target.due_at);
  if (published !== null) {
    return target.confirmed_by_person ? (
      <Trans id="posts.target.confirmed_at">
        Confirmed as published <LocalizedDateTime value={published} timeZone={readZone()} />
      </Trans>
    ) : (
      <Trans id="posts.row.published_at">
        Published <LocalizedDateTime value={published} timeZone={readZone()} />
      </Trans>
    );
  }
  if (due === null || target.operation?.state === "pending") return null;
  return (
    <Trans id="posts.target.due">
      Due <LocalizedDateTime value={due} timeZone={target.due_tz ?? readZone()} />
    </Trans>
  );
}

interface RowProps {
  target: Target;
  variant: Detail["variants"][number] | undefined;
  named: Names;
  place: Place;
  covered: boolean;
  onCommentSent: () => void;
  unapprovable: boolean;
  readAt: Date;
}

// A thread is the first text and each reply after it; a first comment is not a part of it.
const threadParts = (variant: RowProps["variant"]) =>
  1 + (variant?.parts.filter((part) => part.kind === "thread_reply").length ?? 0);

type TextProps = Pick<RowProps, "target" | "variant" | "place" | "onCommentSent"> & {
  readonly words: RefObject<HTMLParagraphElement | null>;
};

type Files = Detail["variants"][number]["media"];

// Only the present draft's files are answered, so where the post changed after its sending they are named as that.
function TargetFiles({ ws, media, fromDraft }: { ws: string; media: Files; fromDraft: boolean }) {
  if (media.length === 0) return null;
  return (
    <>
      {fromDraft ? (
        <p className="text-sm font-medium">
          <Trans id="posts.detail.draft_files">Files from the current draft</Trans>
        </p>
      ) : null}
      <Media ws={ws} media={media} />
    </>
  );
}

// The text that goes out, or went out. A newer one not sent yet stands below it, and a comment is made on the post's
// present text, so only where that text is shown.
function TargetText({ target, variant, place, words, onCommentSent }: TextProps) {
  const sent = target.sent ?? null;
  // Only the words can differ visibly: a change of files or settings alone leaves the present text on screen.
  const newer =
    sent !== null && target.published_at === null && variant !== undefined && variant.text !== sent.text;
  const commented = variant !== undefined && (sent === null || sent.text === variant.text || newer);
  return (
    <>
      <p ref={newer ? undefined : words} data-testid="target-text" className="whitespace-pre-wrap text-sm">
        <DirText>{sent?.text ?? variant?.text ?? ""}</DirText>
      </p>
      <UnscheduledMark shown={target.unscheduled_change} />
      {newer ? (
        <p ref={words} data-testid="target-newer-text" className="whitespace-pre-wrap text-sm">
          <DirText>{variant.text}</DirText>
        </p>
      ) : null}
      <TargetFiles ws={place.ws} media={variant?.media ?? []} fromDraft={sent !== null} />
      {commented ? (
        <SelectionComment
          where={{ workspace: place.ws, postId: place.postId, versionId: place.version }}
          variant={{ channel_id: target.channel_id, locale: target.locale }}
          text={variant.text}
          textRef={words}
          onSent={onCommentSent}
        />
      ) : null}
    </>
  );
}

function TargetRow(props: RowProps) {
  const { target, variant, named, place, covered, onCommentSent, unapprovable, readAt } = props;
  const unapproved = unapprovable && target.schedule_state === "needs_approval";
  const row = useRef<HTMLLIElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const words = useRef<HTMLParagraphElement>(null);
  const refocus = useRef(false);
  // A button that did its work goes away with the next read; focus then moves to the heading of the row.
  useEffect(() => {
    if (!refocus.current || row.current?.contains(document.activeElement)) return;
    refocus.current = false;
    heading.current?.focus();
  });
  const rowPlace = {
    ...place,
    settled: () => {
      refocus.current = true;
    },
  };
  return (
    <Card
      as="li"
      ref={row}
      data-testid="post-target"
      data-word={wordOf(factsOfDetail(target), readAt)}
      className="flex flex-col items-start gap-2"
    >
      <h3 ref={heading} tabIndex={-1} data-testid="target-heading" className="font-medium">
        <DirText>{named.channel}</DirText>
        <LocaleTag locale={target.locale} />
      </h3>
      <TargetSummary target={target} named={named} unapprovable={unapproved} readAt={readAt} />
      <TargetText
        target={target}
        variant={variant}
        place={place}
        words={words}
        onCommentSent={onCommentSent}
      />
      <Settings settings={target.sent?.settings ?? target.settings} />
      {target.attempts === undefined ? null : (
        <Attempts
          attempts={target.attempts}
          ended={target.operation !== null && hasEnded(target.operation.state)}
        />
      )}
      <RestoreAnswers place={rowPlace} target={target} channel={named.channel} covered={covered} />
      <TargetActions
        place={rowPlace}
        target={target}
        named={named}
        parts={threadParts(variant)}
        unapprovable={unapproved}
      />
    </Card>
  );
}

const HOLD_WORDS: Readonly<Record<string, (props: { channel: string; resolves: boolean }) => ReactNode>> = {
  held_restore: HeldRestoreWords,
  held_client: HeldClientWords,
  held_media: HeldMediaWords,
  held_queue_paused: HeldQueueWords,
  over_budget: OverBudgetWords,
};

// Why a post waits, for the reasons the screen has words for.
function HoldNote({ reason, channel }: { reason: string | null; channel: string }) {
  const resolves = useCan(useParams().ws ?? "", "publish.resolve");
  const Words = reason === null ? undefined : HOLD_WORDS[reason];
  return Words === undefined ? null : (
    <p data-testid="target-hold" data-reason={reason} className="text-sm">
      <Words channel={channel} resolves={resolves} />
    </p>
  );
}

interface SummaryProps {
  readonly target: Target;
  readonly named: Names;
  readonly unapprovable: boolean;
  readonly readAt: Date;
}

function TargetSummary({ target, named, unapprovable, readAt }: SummaryProps) {
  const facts = factsOfDetail(target);
  const word = wordOf(facts, readAt);
  const pause = usePauseReason(target.operation?.reason_code, named.provider);
  const line = word === "published" ? evidenceLine(target) : null;
  const address = permalinkOf(target.evidence);
  const context = { provider: named.provider, channel: named.channel };
  return (
    <>
      <p data-testid="target-word" className="font-medium">
        <TargetLabel word={word} {...context} pauseReason={pause} />
      </p>
      <p data-testid="target-meaning" className="text-sm">
        <TargetMeaning
          word={word}
          {...context}
          dueAt={dateOf(target.due_at)}
          zone={target.due_tz ?? readZone()}
          deadline={dateOf(named.row?.reconnect_deadline ?? null)}
          partIndex={facts.partIndex}
          effect={facts.effect}
          reason={facts.reason}
          kind={facts.kind}
          unapprovable={unapprovable}
          readAt={readAt}
        />
      </p>
      {word === "failed" ? <RefusalNext target={target} provider={named.provider} /> : null}
      {target.video_refused ? <VideoRefusedNote provider={named.provider} /> : null}
      <HoldNote reason={target.hold_reason} channel={named.channel} />
      <ThreadParts parts={target.parts} />
      {target.copy_failed ? <CopyFailedNote channel={named.channel} /> : null}
      <p className="text-sm text-text-muted">
        <TargetTimes target={target} />
      </p>
      {target.no_remote_id ? (
        <p data-testid="target-no-id" className="text-sm text-text-muted">
          <Trans id="posts.target.no_id">
            Shoutory has no id for this post on the network, so it cannot be edited or deleted from here.
          </Trans>
        </p>
      ) : null}
      {line === null ? null : (
        <p data-testid="target-evidence" className="text-sm">
          <EvidenceWords line={line} provider={named.provider} />
        </p>
      )}
      {address === null ? null : <PostLink address={address} provider={named.provider} />}
    </>
  );
}

// What to do about a refused send, and the status the network answered with, never its own words. The next step of a
// stopped worker is in the meaning already, and is advised nowhere once a part is out.
function RefusalNext({ target, provider }: { target: Target; provider: string }) {
  const reason = target.operation?.reason_code;
  const step = reason && reason !== "worker_stopped" ? keyWords(reason)?.next_step : undefined;
  const answered = target.attempts?.[0]?.http_status ?? null;
  const network = <DirText>{provider}</DirText>;
  const status = <DirText dir="ltr">{String(answered)}</DirText>;
  return (
    <>
      {step === undefined ? null : (
        <p data-testid="target-next" className="text-sm">
          {step}
        </p>
      )}
      {answered === null ? null : (
        <p data-testid="target-answered" className="text-sm">
          <Trans id="posts.detail.answered">
            {network} answered {status}.
          </Trans>
        </p>
      )}
    </>
  );
}

// How far a thread got: the count, then each part and whether it went.
function ThreadParts({ parts }: { parts: Target["parts"] }) {
  if (parts === undefined) return null;
  const sent = parts.filter((part) => part.state === "published").length;
  return (
    <div data-testid="target-parts" className="text-sm">
      <p>
        <Trans id="posts.detail.parts">
          <LocalizedNumber value={sent} /> of <LocalizedNumber value={parts.length} /> parts sent
        </Trans>
      </p>
      <ul>
        {parts.map((part) => (
          <li key={part.part_index}>
            <PartWords number={part.part_index + 1} state={part.state} />
          </li>
        ))}
      </ul>
    </div>
  );
}

type PartStanding = "sent" | "not_sent" | "sending" | "unconfirmed" | "waiting";

// A person told a part is still to go may post it by hand, so only a part that surely has not left is waiting.
const PART_STANDING: Readonly<Record<OperationState, PartStanding>> = {
  pending: "waiting",
  claimed: "waiting",
  processing: "waiting",
  retry_wait: "waiting",
  paused: "waiting",
  blocked_reconnect: "waiting",
  dispatching: "sending",
  provider_accepted: "sending",
  unknown_external_state: "unconfirmed",
  reconciling: "unconfirmed",
  needs_human: "unconfirmed",
  unverified: "unconfirmed",
  superseded_after_unknown_outcome: "unconfirmed",
  published: "sent",
  failed: "not_sent",
  cancelled: "not_sent",
  missed: "not_sent",
};

function PartWords({ number, state }: { number: number; state: OperationState }) {
  const shown = <LocalizedNumber value={number} />;
  switch (PART_STANDING[state]) {
    case "sent":
      return <Trans id="posts.detail.part_sent">Part {shown}: sent</Trans>;
    case "not_sent":
      return <Trans id="posts.detail.part_not_sent">Part {shown}: not sent</Trans>;
    case "sending":
      return <Trans id="posts.detail.part_sending">Part {shown}: being sent</Trans>;
    case "unconfirmed":
      return <Trans id="posts.detail.part_unconfirmed">Part {shown}: we could not confirm it was sent</Trans>;
    case "waiting":
      return <Trans id="posts.detail.part_waiting">Part {shown}: still to go</Trans>;
  }
}

// The send is tried again by itself; these are what the person can set right on the network meanwhile.
function VideoRefusedNote({ provider }: { provider: string }) {
  return (
    <p data-testid="target-video-refused" className="text-sm font-medium">
      <Trans id="posts.target.video_refused">
        <DirText>{provider}</DirText> will not take a video from this account now. Check on{" "}
        <DirText>{provider}</DirText> that the account's email address is confirmed and today's video limit is
        not used up. Shoutory tries again by itself.
      </Trans>
    </p>
  );
}

function CopyFailedNote({ channel }: { channel: string }) {
  return (
    <p data-testid="target-copy-failed" className="text-sm font-medium">
      <Trans id="posts.detail.copy_failed">
        A picture could not be prepared for {channel}. Change the picture, or nothing will be posted to{" "}
        {channel}.
      </Trans>
    </p>
  );
}

interface ReviewNoteProps {
  readonly ws: string;
  readonly notice: Detail["approval_notice"];
  readonly shown: HeadlineKey;
}

function RequestLink({ ws, request }: { ws: string; request: string }) {
  return (
    <Link
      to={`/w/${ws}/approvals/${request}`}
      className="min-h-6 pointer-coarse:min-h-11 self-start link-alone"
    >
      <Trans id="notices.open_request">Open the request</Trans>
    </Link>
  );
}

// A request nobody may decide, on a post whose headline says something else: a change to what is already out.
function StuckNote({ ws, request }: { ws: string; request: string }) {
  return (
    <section data-testid="post-note" className="flex flex-col gap-1">
      <p className="font-medium">
        <Trans id="posts.note.no_approver">
          Nobody can approve the last request for this post. Ask the Owner or an Admin to check the approval
          policy.
        </Trans>
      </p>
      <RequestLink ws={ws} request={request} />
    </section>
  );
}

type Note = NonNullable<NonNullable<Detail["approval_notice"]>["note"]>;

function Sender({ note }: { note: Note }) {
  const person = note.former_member ? (
    <Trans id="approval.former_member">former member</Trans>
  ) : note.name === null ? (
    <Trans id="activity.actor.client">Client</Trans>
  ) : (
    <DirText>{note.name}</DirText>
  );
  return <ThroughApp who={person} via={note.via} />;
}

// Who sent the post back or rejected it, what they wrote, and the request it was written on.
function ReviewNote({ ws, notice, shown }: ReviewNoteProps) {
  if (notice?.kind === "no_approver" && shown !== "no_approver")
    return <StuckNote ws={ws} request={notice.request_id} />;
  if (!notice || (shown !== "changes_requested" && shown !== "rejected")) return null;
  const note = notice.note;
  const who = !note ? null : <Sender note={note} />;
  return (
    <section data-testid="post-note" className="flex flex-col gap-1">
      {who === null ? null : (
        <p className="font-medium">
          {shown === "rejected" ? (
            <Trans id="posts.note.rejected">{who} rejected it</Trans>
          ) : (
            <Trans id="posts.note.changes">{who} asked for changes</Trans>
          )}
        </p>
      )}
      {note?.comment ? (
        <p dir="auto" className="whitespace-pre-wrap wrap-anywhere">
          {note.comment}
        </p>
      ) : null}
      <RequestLink ws={ws} request={notice.request_id} />
    </section>
  );
}

function RefreshNote({ failed, at }: { failed: ApiError | null; at: Date }) {
  if (failed === null) return null;
  return (
    <p data-testid="post-refresh-note" role="status" className="text-sm">
      <Trans id="posts.refresh_failed">
        We could not refresh this post, so what you see may be out of date.
      </Trans>{" "}
      <Trans id="posts.refresh_as_of">
        Showing it as of <LocalizedDateTime value={at} timeZone={readZone()} />.
      </Trans>
    </p>
  );
}

// The status region is mounted while a read is coming and keeps its place, so the card arriving is announced and moves
// nothing below it.
function FirstConfirmed({ ws, confirmed, waiting }: { ws: string; confirmed: boolean; waiting: boolean }) {
  if (!confirmed && !waiting) return null;
  return (
    <div data-testid="first-post-region" role="status" className="min-h-20">
      {confirmed ? (
        <section data-testid="first-post-confirmed" className="flex flex-col gap-1">
          <h3 className="font-medium">
            <Trans id="first_post.confirmed">Your first post is live and confirmed</Trans>
          </h3>
          <p className="flex flex-wrap gap-x-4 text-sm">
            <Link to={`/w/${ws}/posts/new`} className="min-h-6 pointer-coarse:min-h-11 link-alone">
              <Trans id="first_post.next_post">Write another post</Trans>
            </Link>
            <Link to={`/w/${ws}/channels`} className="min-h-6 pointer-coarse:min-h-11 link-alone">
              <Trans id="first_post.next_channel">Connect another channel</Trans>
            </Link>
          </p>
        </section>
      ) : null}
    </div>
  );
}

// "Send for approval again" goes away with the next read; focus then moves to the headline, which says what changed.
function useHeadlineFocus() {
  const title = useRef<HTMLHeadingElement>(null);
  const sentAway = useRef(false);
  useEffect(() => {
    if (!sentAway.current || document.activeElement !== document.body) return;
    sentAway.current = false;
    title.current?.focus();
  });
  return {
    title,
    settled: () => {
      sentAway.current = true;
    },
  };
}

function Loaded({ ws, ready, refresh }: { ws: string; ready: Ready; refresh: () => void }) {
  const { title, settled } = useHeadlineFocus();
  const { detail, refreshFailed: failed, readAt } = ready;
  const names = useNames(ws);
  const canEdit = useCanEditPosts(ws);
  const [said, say] = useState<ReactNode>(null);
  const [commentsStamp, setCommentsStamp] = useState(0);
  const sentComment = () => setCommentsStamp((now) => now + 1);
  const place = { ws, postId: detail.id, version: detail.current_version_id, refresh, say };
  const headline = headlineOf(detail.status, detail.targets.map(factsOfDetail), detail.approval_notice);
  return (
    <>
      <section data-testid="post-live" role="status" className="flex flex-col gap-1">
        <h2 ref={title} tabIndex={-1} data-testid="post-headline" className="font-heading text-xl">
          <HeadlineWord headline={headline} />
        </h2>
        <p data-testid="post-summary">
          <Summary headline={headline} />
        </p>
        <p data-testid="post-meaning" className="text-sm">
          <HeadlineMeaning headline={headline} />
        </p>
        {said === null ? null : (
          <p data-testid="post-result" className="font-medium">
            {said}
          </p>
        )}
      </section>
      <ReviewNote ws={ws} notice={detail.approval_notice} shown={headline.key} />
      {headline.key === "no_approver" ? (
        <SendAgain place={{ ...place, settled }} targets={detail.targets} />
      ) : null}
      <PostFiling
        workspace={ws}
        postId={detail.id}
        filing={{ labels: detail.labels, campaign: detail.campaign }}
        canEdit={canEdit}
        onChanged={refresh}
      />
      <FirstConfirmed
        ws={ws}
        confirmed={detail.first_confirmed === true}
        waiting={detail.targets.some((target) => target.confirming === true)}
      />
      <RefreshNote failed={failed} at={readAt} />
      <ul className="flex flex-col gap-3">
        {detail.targets.map((target) => (
          <TargetRow
            key={target.variant_id}
            target={target}
            variant={detail.variants.find((one) => one.id === target.variant_id)}
            named={names(target.channel_id, target.channel_name)}
            place={place}
            covered={detail.approval_covers === true}
            onCommentSent={sentComment}
            unapprovable={detail.approval_notice?.kind === "no_approver"}
            readAt={readAt}
          />
        ))}
      </ul>
      <CommentsPanel
        workspace={ws}
        postId={detail.id}
        versionId={detail.current_version_id}
        canEdit={canEdit}
        stamp={commentsStamp}
        onSent={sentComment}
        onApplied={refresh}
      />
      {detail.targets.some((target) => target.actions.includes("duplicate")) ? (
        <DuplicateButton place={place} />
      ) : null}
      <SharePreviewButton workspaceId={ws} postId={detail.id} />
      {detail.activity === undefined ? null : <PostActivity activity={detail.activity} />}
    </>
  );
}

function Failed({ error, retry }: { error: ApiError; retry: () => void }) {
  return (
    <div className="flex flex-col items-start gap-3">
      <ErrorPanel
        what={<Trans id="posts.detail.failed.what">We could not load this post</Trans>}
        error={error}
      />
      <Button data-testid="post-retry" onPress={retry}>
        <Trans id="posts.retry">Try again</Trans>
      </Button>
    </div>
  );
}

function PostDetail({ ws, postId }: { ws: string; postId: string }) {
  const { state, retry, refresh } = usePostDetail(ws, postId);
  if (state.status === "failed" && state.error.state === "not_found") return <NotFoundPage />;
  if (state.status === "failed" && state.error.state === "forbidden") return <ForbiddenPage />;
  return (
    <div data-testid="post-state" data-state={state.status} className="flex flex-col gap-5">
      <Link to={`/w/${ws}/posts`} className="min-h-6 pointer-coarse:min-h-11 self-start link-alone">
        <Trans id="posts.detail.back">All posts</Trans>
      </Link>
      <h1 className="font-heading text-2xl">
        <Trans id="posts.detail.title">Post</Trans>
      </h1>
      {state.status === "loading" ? (
        <LoadingStatus
          shape="detail"
          label={<Trans id="posts.detail.loading">Loading this post</Trans>}
          retry={retry}
        />
      ) : null}
      {state.status === "failed" ? <Failed error={state.error} retry={retry} /> : null}
      {state.status === "ready" ? <Loaded ws={ws} ready={state} refresh={refresh} /> : null}
    </div>
  );
}

export function PostDetailPage() {
  const { ws = "", postId = "" } = useParams();
  const shell = useShellData();
  if (isUnknownWorkspace(shell, ws)) return <NotFoundPage />;
  return <PostDetail key={`${ws}/${postId}`} ws={ws} postId={postId} />;
}
