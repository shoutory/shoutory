import { Trans, useLingui } from "@lingui/react/macro";
import type { ReviewerSteps } from "@shoutory/core/approval/view-model";
import { type Dispatch, type SetStateAction, useCallback, useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { z } from "zod";
import { readZone } from "../../account/prefs";
import { useActions } from "../../auth/auth-frame";
import { ApiError, keyedPost } from "../../http/client";
import { formatDate, formatNumber } from "../../i18n/i18n";
import { Banner } from "../../ui/banner";
import { Button } from "../../ui/button";
import { Choice, Choices } from "../../ui/choices";
import { DirText } from "../../ui/dir-text";
import { LocalizedDateTime, useFormatPrefs } from "../../ui/localized";
import { TextField } from "../../ui/text-field";
import { ensureTemporal, zonePair } from "../../zones/zone-pair";
import { cityOf, ZonePicker } from "../../zones/zone-picker";
import { LinkNote } from "../links/link-note";
import { keptLong } from "../links/links-data";
import { type Approval, type Issue, type Target, variantKey, wallClock } from "./composer-data";
import type { SaveState } from "./composer-save";
import { idsSchema, scheduledSchema } from "./publish-calls";
import { PublishRefusal } from "./publish-refusal";
import { QueueAdd } from "./queue-add";

const issueSchema = z.array(
  z.object({
    variant: z.number(),
    key: z.string(),
    reason: z.string(),
    names: z.array(z.string()).optional(),
  }),
);

export interface PublishProps {
  workspace: string;
  postId: string | undefined;
  zone: string;
  /** The first value of the schedule field for a post that is not scheduled yet. */
  initialWhen?: string;
  selected: readonly string[];
  targets: readonly Target[];
  approval: Approval;
  channelOk: (channelId: string) => boolean;
  issues: readonly Issue[];
  saveState: SaveState;
  online: boolean;
  pending: readonly string[];
  saveNow: (resolve?: boolean) => Promise<boolean>;
  onIssues: (issues: Issue[]) => void;
  onEdit: () => void;
  onDuplicate: () => void;
  onChanged: () => void;
}

const keyOfTarget = (target: Target) => variantKey({ channelId: target.channel_id, locale: target.locale });

function eligible(props: PublishProps, action: string): Target[] {
  return props.selected.flatMap((key) => {
    const target = props.targets.find((one) => keyOfTarget(one) === key);
    return target?.actions.includes(action) ? [target] : [];
  });
}

type Availability = { ids: string[]; reason: null } | { ids: []; reason: string };

// Whether an action can be taken now: the server lists it for the target, the channel is connected, the draft is saved
// and nothing in the checks blocks it. The reason is shown beside the button that is not available.
function useAvailability(props: PublishProps): (action: string) => Availability {
  const { t } = useLingui();
  return (action) => {
    const to = (reason: string): Availability => ({ ids: [], reason });
    const covered = props.selected.every((key) =>
      props.targets.some((target) => keyOfTarget(target) === key),
    );
    if (!props.online)
      return to(t({ id: "auth.offline", message: "You are offline. This needs the server." }));
    if (props.postId === undefined || !covered || props.saveState !== "saved") {
      return to(t({ id: "composer.publish.wait_save", message: "Wait for your changes to be saved first." }));
    }
    const shown = eligible(props, action);
    if (shown.length === 0) {
      return to(
        t({ id: "composer.publish.nothing", message: "Nothing in this post can be sent from here." }),
      );
    }
    const usable = shown.filter((target) => props.channelOk(target.channel_id));
    if (usable.length === 0) return to(t({ id: "composer.publish.reconnect", message: "Reconnect needed" }));
    const channels = new Set(usable.map((target) => target.channel_id));
    const blocking = props.issues.filter((issue) => channels.has(issue.channelId)).length;
    if (blocking > 0) {
      return to(t({ id: "composer.publish.fix", message: `Fix ${blocking} problems in the checks first.` }));
    }
    return { ids: [...new Set(usable.map((target) => target.variant_id))], reason: null };
  };
}

// The zone of this post, the same moment in the member's own zone while choosing, and the next valid time after a gap.
function ZoneFields({
  zone,
  onZone,
  local,
  fold,
  hint,
  onHint,
}: {
  zone: string;
  onZone: (zone: string) => void;
  local: string;
  fold: string;
  hint: string | null;
  onHint: (time: string) => void;
}) {
  const { t } = useLingui();
  const prefs = useFormatPrefs();
  const [ready, setReady] = useState(false);
  const [failure, setFailure] = useState<unknown>(null);
  useEffect(() => {
    ensureTemporal().then(() => setReady(true), setFailure);
  }, []);
  // The router's error page is where an unexpected failure is reported; a throw during render is what reaches it.
  if (failure !== null) throw failure;
  const pair = ready ? zonePair(local, zone, readZone(), fold, prefs) : null;
  const time = hint?.slice(11, 16) ?? "";
  return (
    <>
      <ZonePicker
        label={t({ id: "composer.schedule.zone_label", message: "Post time zone" })}
        value={zone}
        onChange={onZone}
      />
      <p data-testid="zone-pair" aria-live="polite" className="min-h-6 text-sm">
        {pair}
      </p>
      {hint === null ? null : (
        <Button data-testid="schedule-gap-hint" onPress={() => onHint(hint)}>
          {t({ id: "composer.schedule.gap_hint", message: `Choose ${time}` })}
        </Button>
      )}
    </>
  );
}

export function ScheduleField({
  zone,
  onZone,
  value,
  onChange,
  problem,
  fold,
  onFold,
  hint,
}: {
  zone: string;
  onZone: (zone: string) => void;
  value: string;
  onChange: (value: string) => void;
  problem: string | null;
  fold: string;
  onFold: (fold: string) => void;
  hint: string | null;
}) {
  const { t, i18n } = useLingui();
  const prefs = useFormatPrefs();
  const city = cityOf(zone, i18n.locale === "ar" ? "ar" : "en");
  const day = value.slice(0, 10);
  const date = /^\d{4}-\d\d-\d\d$/.test(day) ? formatDate(new Date(`${day}T12:00:00Z`), prefs, "UTC") : day;
  const words: Record<string, string> = {
    passed: t({
      id: "composer.schedule.passed",
      message: "That time has passed. Pick a later time or publish now.",
    }),
    local_time_nonexistent: t({
      id: "composer.schedule.gap",
      message: `This time does not exist on ${date}. Pick another time`,
    }),
    local_time_ambiguous: t({
      id: "composer.schedule.fold",
      message: "That time happens twice. Choose which one.",
    }),
    invalid_local: t({ id: "composer.schedule.invalid", message: "Enter a date and a time." }),
    invalid_zone: t({
      id: "composer.schedule.invalid_zone",
      message: "That time zone is not recognised. Pick a zone from the list and try again.",
    }),
  };
  return (
    <div data-testid="schedule-problem" className="flex flex-col gap-3">
      <TextField
        type="datetime-local"
        ltr
        testId="schedule-when"
        label={t({ id: "composer.schedule.label", message: `Date and time (Time zone: ${city})` })}
        value={value}
        onChange={onChange}
        {...(problem === null ? {} : { errorMessage: words[problem] ?? words.invalid_local ?? "" })}
      />
      <ZoneFields zone={zone} onZone={onZone} local={value} fold={fold} hint={hint} onHint={onChange} />
      {problem === "local_time_ambiguous" ? (
        <Choices
          label={t({ id: "composer.schedule.fold_label", message: "Which one" })}
          value={fold}
          onChange={onFold}
        >
          <Choice value="earlier" testId="fold-earlier">
            <Trans id="composer.schedule.earlier">Earlier</Trans>
          </Choice>
          <Choice value="later" testId="fold-later">
            <Trans id="composer.schedule.later">Later</Trans>
          </Choice>
        </Choices>
      ) : null}
    </div>
  );
}

// What to show first: the wall time, zone and fold choice of a variant already scheduled, as the server stored them, so
// "Update schedule" keeps all three; an older row without the stored wall time falls back to the instant.
function firstScheduled(targets: readonly Target[], selected: readonly string[], zone: string) {
  const due = targets.find(
    (target) => selected.includes(keyOfTarget(target)) && target.due_at && target.due_tz,
  );
  if (!due?.due_at || !due.due_tz) return { local: "", zone, fold: "" };
  return {
    local: due.local_due ?? wallClock(due.due_tz, new Date(due.due_at)),
    zone: due.due_tz,
    fold: due.due_disambiguation ?? "",
  };
}

const RESET_REASON = "approval_reset_needs_confirm";

const INLINE = new Set([
  "local_time_nonexistent",
  "local_time_ambiguous",
  "invalid_local",
  "invalid_zone",
  "in_the_past",
]);

export function problemOf(passed: boolean, reason: string): string | null {
  if (passed || reason === "in_the_past") return "passed";
  return INLINE.has(reason) ? reason : null;
}

// `started` is set when an Undo found that the sending had begun.
type Sent = { ids: string[]; started: boolean; keptLong: number } | null;

interface Scheduled {
  at: Date;
  zone: string;
  /** How many links the shortener left as written. */
  keptLong: number;
}

// The checks the server's strict answer names, by variant position in the order the targets were sent.
function issuesOfRefusal(error: ApiError, order: readonly Target[]): Issue[] {
  const list = issueSchema.safeParse(error.lists?.issues);
  if (error.details?.reason !== "variant_invalid" || !list.success) return [];
  return list.data.flatMap((one) => {
    const named = order[one.variant];
    return named
      ? [
          {
            channelId: named.channel_id,
            variant: variantKey({ channelId: named.channel_id, locale: named.locale }),
            key: one.key,
            reason: one.reason,
            ...(one.names === undefined ? {} : { names: one.names }),
          },
        ]
      : [];
  });
}

// A strict refusal puts its checks under the fields; the error itself is still raised to be shown.
function shown(props: PublishProps, error: unknown): unknown {
  if (!(error instanceof ApiError)) return error;
  const order = eligible(props, "schedule").filter((one) => props.channelOk(one.channel_id));
  props.onIssues(issuesOfRefusal(error, order));
  return error;
}

// The time being chosen, and whether it has passed or needs a choice between its two occurrences.
function useWhen(props: PublishProps, clear: () => void) {
  const [first] = useState(() => firstScheduled(props.targets, props.selected, props.zone));
  const [local, setLocal] = useState(first.local || (props.initialWhen ?? ""));
  const [zone, setZone] = useState(first.zone);
  const [fold, setFold] = useState(first.fold);
  const [passed, setPassed] = useState(false);
  const change = (value: string) => {
    setLocal(value);
    setPassed(false);
    setFold("");
    clear();
  };
  const changeZone = (next: string) => {
    setZone(next);
    setPassed(false);
    setFold("");
    clear();
  };
  return { local, zone, fold, setFold, passed, setPassed, change, changeZone };
}

// An update names only the variants whose change is not scheduled yet; a first schedule names them all.
function scheduleBody(
  pending: readonly string[],
  all: readonly string[],
  when: { local: string; zone: string; fold: string },
) {
  const named = pending.length > 0 ? all.filter((id) => pending.includes(id)) : all;
  return {
    local_due: when.local,
    due_tz: when.zone,
    variant_ids: named.length > 0 ? named : all,
    ...(when.fold ? { fold: when.fold } : {}),
  };
}

type Call = ReturnType<typeof useActions>;
type Post = ReturnType<typeof keyedPost>;

// What can be done to a sending that has begun or is about to: take it back while it has not started, or cancel it.
function useSentActions(args: {
  props: PublishProps;
  call: Call;
  post: Post;
  base: string;
  sent: Sent;
  setSent: Dispatch<SetStateAction<Sent>>;
}) {
  const { props, call, post, base, sent, setSent } = args;
  // Sending that has begun cannot be undone here; the refusal is an answer, shown with the Cancel the server lists.
  const undo = () =>
    call.run("undo", async () => {
      try {
        await post(idsSchema, `${base}/unschedule`, { variant_ids: sent?.ids ?? [] });
      } catch (error) {
        if (!(error instanceof ApiError) || error.details?.reason !== "post_in_flight") throw error;
        setSent((now) => now && { ...now, started: true });
        props.onChanged();
        return;
      }
      setSent(null);
      props.onChanged();
    });
  const cancellable = props.targets.flatMap((target) =>
    sent?.ids.includes(target.variant_id) && target.actions.includes("cancel") && target.operation
      ? [target.operation.id]
      : [],
  );
  const cancel = () =>
    call.run("cancel", async () => {
      for (const id of cancellable) {
        await post(z.looseObject({}), `/api/v1/workspaces/${props.workspace}/operations/${id}/cancel`, {});
      }
      setSent(null);
      props.onChanged();
    });
  return { undo, cancel, cancellable };
}

function usePublishActions(props: PublishProps, setSent: Dispatch<SetStateAction<Sent>>, sent: Sent) {
  const call = useActions();
  const [post] = useState(keyedPost);
  const availability = useAvailability(props);
  // Set once the server said that the change would end an approval, so the next press carries the confirmation. A new
  // time asks again, since the confirmation was for the one before.
  const [confirmReset, setConfirmReset] = useState(false);
  const when = useWhen(props, () => {
    call.reset();
    setConfirmReset(false);
  });
  const [scheduled, setScheduled] = useState<Scheduled | null>(null);
  const [awaiting, setAwaiting] = useState(false);
  const base = `/api/v1/workspaces/${props.workspace}/posts/${props.postId}`;

  const schedule = () =>
    call.run("schedule", async () => {
      if (when.local === "" || when.local <= wallClock(when.zone, new Date())) return when.setPassed(true);
      if (!(await props.saveNow(true))) return;
      const body = {
        ...scheduleBody(props.pending, availability("schedule").ids, when),
        ...(confirmReset ? { confirm_approval_reset: true } : {}),
      };
      const done = await post(scheduledSchema, `${base}/schedule`, body).catch((error: unknown) => {
        if (error instanceof ApiError && error.details?.reason === RESET_REASON) setConfirmReset(true);
        throw shown(props, error);
      });
      if (done.outcome === "needs_approval") return setAwaiting(true);
      setScheduled({ at: new Date(done.due_at), zone: done.due_tz, keptLong: keptLong(done.warnings) });
    });

  const publish = () =>
    call.run("publish", async () => {
      if (!(await props.saveNow(true))) return;
      const body = { variant_ids: availability("publish_now").ids };
      const done = await post(idsSchema, `${base}/publish`, body);
      if (done.outcome === "needs_approval") return setAwaiting(true);
      setSent({ ids: done.variant_ids, started: false, keptLong: keptLong(done.warnings) });
    });

  const sentActions = useSentActions({ props, call, post, base, sent, setSent });

  const asker = useAsker(setConfirmReset);

  return {
    call,
    availability,
    when,
    scheduled,
    awaiting,
    confirmReset,
    schedule,
    publish,
    ...asker,
    ...sentActions,
  };
}

// Cancel closes the reset prompt and hands the focus back to the schedule button that asked.
function useAsker(setConfirmReset: Dispatch<SetStateAction<boolean>>) {
  const scheduleButton = useRef<HTMLButtonElement>(null);
  const cancelReset = () => {
    setConfirmReset(false);
    scheduleButton.current?.focus();
  };
  return { scheduleButton, cancelReset };
}

// The server said that this change would end an approval. The prompt is an alert that takes the focus, so a screen
// reader announces it and a keyboard user lands on it, and Cancel closes it without sending anything.
function ResetPrompt({ onCancel }: { onCancel: () => void }) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => box.current?.focus(), []);
  return (
    <div
      ref={box}
      tabIndex={-1}
      role="alert"
      data-testid="approval-reset-note"
      className="flex flex-col gap-2"
    >
      <p>
        <Trans id="composer.publish.reset">
          This change will ask for approval again. Press the button once more to confirm.
        </Trans>
      </p>
      <div>
        <Button data-testid="approval-reset-cancel" onPress={onCancel}>
          <Trans id="composer.publish.reset_cancel">Cancel</Trans>
        </Button>
      </div>
    </div>
  );
}

function Awaiting({ open }: { open: () => void }) {
  return (
    <Banner tone="info" announce={false}>
      <div data-testid="approval-submitted" className="flex flex-wrap items-center gap-3">
        <span>
          <Trans id="composer.publish.awaiting">
            Submitted for approval. It is scheduled once the approvers agree.
          </Trans>
        </span>
        <Button data-testid="schedule-open" onPress={open}>
          <Trans id="composer.publish.open">Open post</Trans>
        </Button>
      </div>
    </Banner>
  );
}

function Result({ scheduled, open }: { scheduled: Scheduled; open: () => void }) {
  const { i18n } = useLingui();
  return (
    <Banner tone="info" announce={false}>
      <div data-testid="schedule-done" className="flex flex-wrap items-center gap-3">
        <span>
          <Trans id="composer.publish.scheduled">
            Scheduled for <LocalizedDateTime value={scheduled.at} timeZone={scheduled.zone} /> (
            {cityOf(scheduled.zone, i18n.locale === "ar" ? "ar" : "en")})
          </Trans>
        </span>
        <Button data-testid="schedule-open" onPress={open}>
          <Trans id="composer.publish.open">Open post</Trans>
        </Button>
        <LinkNote count={scheduled.keptLong} />
      </div>
    </Banner>
  );
}

function Sending({
  actions,
  started,
  keptLong,
  open,
}: {
  actions: Actions;
  started: boolean;
  keptLong: number;
  open: () => void;
}) {
  const { call } = actions;
  return (
    <Banner tone="info" announce={false}>
      <div data-testid="publish-sent" className="flex flex-wrap items-center gap-3">
        <span>
          <Trans id="composer.publish.sent">Sent to the queue</Trans>
        </span>
        {started ? (
          <>
            <span data-testid="publish-started">
              <Trans id="composer.publish.started">
                It has started sending, so it can no longer be taken back here.
              </Trans>
            </span>
            {actions.cancellable.length === 0 ? null : (
              <Button
                data-testid="publish-cancel"
                busy={call.busy === "cancel"}
                onPress={() => void actions.cancel()}
              >
                <Trans id="posts.action.cancel">Cancel</Trans>
              </Button>
            )}
          </>
        ) : (
          <Button data-testid="publish-undo" busy={call.busy === "undo"} onPress={() => void actions.undo()}>
            <Trans id="composer.publish.undo">Undo (until sending starts)</Trans>
          </Button>
        )}
        <Button data-testid="publish-open" onPress={open}>
          <Trans id="composer.publish.open">Open post</Trans>
        </Button>
        <LinkNote count={keptLong} />
      </div>
    </Banner>
  );
}

function Failure({ props, error }: { props: PublishProps; error: ApiError }) {
  const { t } = useLingui();
  const reason = error.details?.reason ?? "";
  if (INLINE.has(reason) || reason === RESET_REASON) return null;
  if (reason === "variant_invalid") {
    return (
      <p role="alert">
        {t({
          id: "composer.publish.invalid",
          message: "Some channels need changes before this can be sent. Nothing was scheduled.",
        })}
      </p>
    );
  }
  return (
    <PublishRefusal
      testId="schedule-failure"
      error={error}
      onEdit={props.onEdit}
      onDuplicate={props.onDuplicate}
    />
  );
}

type Actions = ReturnType<typeof usePublishActions>;

function Reviewers({ approval }: { approval: Approval }) {
  const { t } = useLingui();
  const prefs = useFormatPrefs();
  const steps = approval.covers ? approval.reviewers : undefined;
  if (!steps) return null;
  const who = (step: ReviewerSteps[number]) => {
    if (step.kind === "portal") {
      return t({ id: "composer.reviewers.portal", message: "The client, in the review portal" });
    }
    return step.kind === "role" ? (step.role_label ?? "") : step.names.join(", ");
  };
  const needed = (count: number) =>
    t({ id: "composer.reviewers.needed", message: `${formatNumber(count, prefs)} approvals needed` });
  return (
    <div data-testid="approval-reviewers" className="flex flex-col gap-1 text-sm">
      <p>
        <Trans id="composer.reviewers.title">This post will be reviewed by</Trans>
      </p>
      <ol className="flex flex-col gap-1">
        {steps.map((step) => (
          <li key={step.step_no}>
            {t({ id: "composer.reviewers.step", message: `Step ${formatNumber(step.step_no, prefs)}` })}
            {": "}
            <DirText>{who(step)}</DirText>
            {step.min_approvals > 1 ? ` (${needed(step.min_approvals)})` : ""}
          </li>
        ))}
      </ol>
    </div>
  );
}

function Buttons({ actions, updating, covers }: { actions: Actions; updating: boolean; covers: boolean }) {
  const { call, availability } = actions;
  const when = availability("schedule");
  const now = availability("publish_now");
  return (
    <>
      <div className="flex flex-wrap items-start gap-3">
        <Button
          ref={actions.scheduleButton}
          data-testid="schedule-submit"
          busy={call.busy === "schedule"}
          aria-disabled={when.reason !== null}
          {...(when.reason === null ? {} : { reason: when.reason })}
          onPress={() => void actions.schedule()}
        >
          {covers ? (
            <Trans id="composer.publish.submit_approval">Submit for approval</Trans>
          ) : updating ? (
            <Trans id="composer.publish.update">Update schedule</Trans>
          ) : (
            <Trans id="composer.publish.schedule">Schedule</Trans>
          )}
        </Button>
        <Button
          data-testid="publish-now"
          busy={call.busy === "publish"}
          aria-disabled={now.reason !== null}
          {...(now.reason === null ? {} : { reason: now.reason })}
          onPress={() => void actions.publish()}
        >
          <Trans id="composer.publish.now">Publish now</Trans>
        </Button>
      </div>
      {now.ids.length >= 3 ? (
        <p>
          <Trans id="composer.publish.summary">This posts to {now.ids.length} channels now.</Trans>
        </p>
      ) : null}
    </>
  );
}

export function PublishBar(props: PublishProps) {
  const navigate = useNavigate();
  const [sent, setSent] = useState<Sent>(null);
  const actions = usePublishActions(props, setSent, sent);
  const { call, scheduled, awaiting } = actions;
  const detail = `/w/${props.workspace}/posts/${props.postId}`;
  const open = useCallback(() => void navigate(detail), [navigate, detail]);
  const problem = problemOf(actions.when.passed, call.failure?.details?.reason ?? "");
  return (
    <section aria-labelledby="composer-publish" className="flex flex-col gap-4">
      <h2 id="composer-publish" className="font-heading text-xl">
        <Trans id="composer.publish.title">Schedule</Trans>
      </h2>
      <div role="status" data-testid="publish-live">
        {awaiting ? <Awaiting open={open} /> : null}
        {scheduled !== null ? <Result scheduled={scheduled} open={open} /> : null}
        {!awaiting && scheduled === null && sent !== null ? (
          <Sending actions={actions} started={sent.started} keptLong={sent.keptLong} open={open} />
        ) : null}
      </div>
      {!awaiting && scheduled === null && sent === null ? (
        <>
          <ScheduleField
            zone={actions.when.zone}
            onZone={actions.when.changeZone}
            value={actions.when.local}
            onChange={actions.when.change}
            problem={problem}
            fold={actions.when.fold}
            onFold={actions.when.setFold}
            hint={
              call.failure?.details?.reason === "local_time_nonexistent"
                ? (call.failure.details.next_valid_local ?? null)
                : null
            }
          />
          {actions.confirmReset ? <ResetPrompt onCancel={actions.cancelReset} /> : null}
          <Buttons actions={actions} updating={props.pending.length > 0} covers={props.approval.covers} />
          <Reviewers approval={props.approval} />
          <QueueAdd props={props} />
        </>
      ) : null}
      {call.failure ? <Failure props={props} error={call.failure} /> : null}
    </section>
  );
}
