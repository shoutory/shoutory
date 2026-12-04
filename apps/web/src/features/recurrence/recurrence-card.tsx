import { plural } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { type ParsedRule, parseRule } from "@shoutory/core/time/rrule";
import { useState } from "react";
import { z } from "zod";
import { ApiError, keyedPost, request } from "../../http/client";
import { formatDate, formatNumber } from "../../i18n/i18n";
import { useOnline } from "../../shell/offline-banner";
import { Button } from "../../ui/button";
import { Dialog } from "../../ui/dialog";
import { DirText } from "../../ui/dir-text";
import { ErrorPanel } from "../../ui/error-panel";
import { useFormatPrefs } from "../../ui/localized";
import { useTemporal } from "../../zones/zone-pair";
import { cityOf } from "../../zones/zone-picker";
import { pausedSchema, type Rule, ruleSchema, weekdayDate } from "./recurrence-data";
import { Preview } from "./recurrence-preview";

function Reason({ reason }: { reason: string | null }) {
  switch (reason) {
    case "template_unavailable":
      return (
        <Trans id="recurring.reason.template">
          The draft is no longer a draft, or its media was refused.
        </Trans>
      );
    case "channel_disconnected":
      return <Trans id="recurring.reason.channel">A channel of the draft is not connected.</Trans>;
    case "author_unavailable":
      return <Trans id="recurring.reason.author">The person who made this can no longer edit posts.</Trans>;
    case "no_eligible_approver":
      return (
        <Trans id="recurring.reason.approver">
          No one but the person who made this can approve its posts. Change the approval steps, then resume.
        </Trans>
      );
    case "rule_invalid":
      return <Trans id="recurring.reason.rule">The repeat could not be read.</Trans>;
    default:
      return <Trans id="recurring.reason.user">You paused this recurring post.</Trans>;
  }
}

function Facts({ rule, parsed }: { rule: Rule; parsed: ParsedRule }) {
  const { t, i18n } = useLingui();
  const prefs = useFormatPrefs();
  const freq = {
    DAILY: t({ id: "recurring.editor.freq.daily", message: "Daily" }),
    WEEKLY: t({ id: "recurring.editor.freq.weekly", message: "Weekly" }),
    MONTHLY: t({ id: "recurring.editor.freq.monthly", message: "Monthly" }),
  }[parsed.freq];
  const days = (parsed.byDay ?? []).map((day) =>
    formatDate(weekdayDate(day), prefs, "UTC", { weekday: "short" }),
  );
  const interval = formatNumber(parsed.interval, prefs);
  const city = cityOf(rule.tz, i18n.locale === "ar" ? "ar" : "en");
  return (
    <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 text-sm">
      <dt className="text-text-muted">
        <Trans id="recurring.editor.repeat">Repeat</Trans>
      </dt>
      <dd>{freq}</dd>
      {parsed.interval > 1 ? (
        <>
          <dt className="text-text-muted">
            <Trans id="recurring.card.every">Every</Trans>
          </dt>
          <dd>{interval}</dd>
        </>
      ) : null}
      {days.length > 0 ? (
        <>
          <dt className="text-text-muted">
            <Trans id="recurring.editor.weekdays">On these days</Trans>
          </dt>
          <dd>{days.join(", ")}</dd>
        </>
      ) : null}
      {parsed.byMonthDay === null ? null : (
        <>
          <dt className="text-text-muted">
            <Trans id="recurring.card.monthdays">Days of the month</Trans>
          </dt>
          <dd>
            <bdi dir="ltr">{parsed.byMonthDay.join(", ")}</bdi>
          </dd>
        </>
      )}
      <dt className="text-text-muted">
        <Trans id="recurring.editor.time">Time</Trans>
      </dt>
      <dd>
        <bdi dir="ltr">{rule.local_time}</bdi> <DirText>{city}</DirText>
      </dd>
      <End parsed={parsed} />
    </dl>
  );
}

function End({ parsed }: { parsed: ParsedRule }) {
  const prefs = useFormatPrefs();
  const times = formatNumber(parsed.count ?? 0, prefs);
  return (
    <>
      <dt className="text-text-muted">
        <Trans id="recurring.editor.end">Ends</Trans>
      </dt>
      <dd>
        {parsed.until !== null ? (
          formatDate(new Date(`${parsed.until}T00:00:00Z`), prefs, "UTC", { dateStyle: "medium" })
        ) : parsed.count !== null ? (
          <Trans id="recurring.card.after">After {times} times</Trans>
        ) : (
          <Trans id="recurring.editor.end.never">Never</Trans>
        )}
      </dd>
    </>
  );
}

function Details({ rule }: { rule: Rule }) {
  const ready = useTemporal();
  if (!ready) return null;
  const parsed = parseRule(rule.rule);
  return (
    <>
      {parsed.ok ? <Facts rule={rule} parsed={parsed.rule} /> : null}
      {rule.active && parsed.ok ? (
        <Preview rule={{ rule: rule.rule, startsOn: rule.starts_on, time: rule.local_time, tz: rule.tz }} />
      ) : null}
    </>
  );
}

function PauseBody({
  rule,
  busy,
  refused,
  onClose,
  onConfirm,
}: {
  rule: Rule;
  busy: boolean;
  refused: ApiError | null;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const { t } = useLingui();
  const online = useOnline();
  const count = rule.replaceable_count;
  const shown = formatNumber(count, useFormatPrefs());
  return (
    <div className="flex flex-col gap-3">
      <p data-testid="recurring-pause-count">
        {t({
          id: "recurring.pause.count",
          message: plural(count, {
            0: "No scheduled posts will be removed.",
            one: "1 scheduled post will be removed.",
            other: `${shown} scheduled posts will be removed.`,
          }),
        })}
      </p>
      <p>
        <Trans id="recurring.pause.effect">
          A post you edited or moved is kept. Resume starts again from now and never creates a post for a date
          that has passed.
        </Trans>
      </p>
      {refused === null ? null : (
        <ErrorPanel
          focusOnMount
          error={refused}
          what={<Trans id="recurring.pause.refused.what">We could not pause this recurring post</Trans>}
          meaning={<Trans id="recurring.pause.refused.meaning">Nothing was changed. Try again.</Trans>}
        />
      )}
      <div className="flex flex-wrap justify-end gap-3">
        <Button onPress={onClose}>
          <Trans id="recurring.pause.cancel">Cancel</Trans>
        </Button>
        <Button
          data-testid="recurring-pause-confirm"
          busy={busy}
          aria-disabled={!online || busy}
          {...(online
            ? {}
            : { reason: t({ id: "auth.offline", message: "You are offline. This needs the server." }) })}
          onPress={onConfirm}
        >
          <Trans id="recurring.pause.confirm">Pause recurring post</Trans>
        </Button>
      </div>
    </div>
  );
}

// Pause says what it removes before it does; the count is the one the list read, and the server removes what is still
// untouched when it runs.
function PauseDialog({
  workspace,
  rule,
  onClose,
  onDone,
}: {
  workspace: string;
  rule: Rule;
  onClose: () => void;
  onDone: (saved: Rule, removed: number) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<ApiError | null>(null);
  const [post] = useState(keyedPost);
  const { name } = rule;
  const confirm = async () => {
    setBusy(true);
    setRefused(null);
    try {
      const { removed, ...saved } = await post(
        pausedSchema,
        `/api/v1/workspaces/${workspace}/recurrence-rules/${rule.id}/pause`,
        {},
      );
      onDone(saved, removed);
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      setRefused(error);
      setBusy(false);
    }
  };
  return (
    <Dialog
      isOpen
      role="alertdialog"
      locked={busy}
      onOpenChange={(open) => !open && onClose()}
      title={
        <Trans id="recurring.pause.title">
          Pause <DirText>{name}</DirText>?
        </Trans>
      }
    >
      <div data-testid="recurring-pause-dialog">
        <PauseBody
          rule={rule}
          busy={busy}
          refused={refused}
          onClose={onClose}
          onConfirm={() => void confirm()}
        />
      </div>
    </Dialog>
  );
}

function DeleteBody({
  rule,
  busy,
  refused,
  onClose,
  onConfirm,
  onReload,
}: {
  rule: Rule;
  busy: boolean;
  refused: ApiError | null;
  onClose: () => void;
  onConfirm: () => void;
  onReload: () => void;
}) {
  const { t } = useLingui();
  const online = useOnline();
  const count = rule.replaceable_count;
  const shown = formatNumber(count, useFormatPrefs());
  const stale = refused?.details?.reason === "version_changed";
  return (
    <div className="flex flex-col gap-3" data-testid="recurring-delete-dialog">
      <p data-testid="recurring-delete-count">
        {t({
          id: "recurring.delete.count",
          message: plural(count, {
            0: "No scheduled posts will be removed.",
            one: "1 scheduled post will be removed.",
            other: `${shown} scheduled posts will be removed.`,
          }),
        })}
      </p>
      <p>
        <Trans id="recurring.delete.effect">
          Posts you edited or moved, and posts already sending or published, stay as ordinary posts. The draft
          stays a draft. This cannot be undone.
        </Trans>
      </p>
      {refused === null ? null : (
        <ErrorPanel
          focusOnMount
          error={refused}
          what={<Trans id="recurring.delete.refused.what">We could not delete this recurring post</Trans>}
          meaning={
            stale ? (
              <Trans id="recurring.delete.refused.stale">
                Nothing was deleted. This recurring post changed since you opened it. Reload to see the
                change.
              </Trans>
            ) : (
              <Trans id="recurring.delete.refused.meaning">Nothing was deleted. Try again.</Trans>
            )
          }
        />
      )}
      <div className="flex flex-wrap justify-end gap-3">
        <Button onPress={onClose}>
          <Trans id="recurring.delete.cancel">Cancel</Trans>
        </Button>
        {stale ? (
          <Button data-testid="recurring-delete-reload" onPress={onReload}>
            <Trans id="recurring.delete.reload">Reload</Trans>
          </Button>
        ) : (
          <Button
            data-testid="recurring-delete-confirm"
            busy={busy}
            aria-disabled={!online || busy}
            {...(online
              ? {}
              : { reason: t({ id: "auth.offline", message: "You are offline. This needs the server." }) })}
            onPress={onConfirm}
          >
            <Trans id="recurring.delete.confirm">Delete recurring post</Trans>
          </Button>
        )}
      </div>
    </div>
  );
}

// A second delete finds the rule gone, which is what was asked for.
function DeleteDialog({
  workspace,
  rule,
  onClose,
  onDone,
  onReload,
}: {
  workspace: string;
  rule: Rule;
  onClose: () => void;
  onDone: () => void;
  onReload: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<ApiError | null>(null);
  const { name } = rule;
  const confirm = async () => {
    setBusy(true);
    setRefused(null);
    try {
      await request(z.undefined(), `/api/v1/workspaces/${workspace}/recurrence-rules/${rule.id}`, {
        method: "DELETE",
        envelope: false,
        headers: { "If-Match": `"${rule.version}"` },
      });
      onDone();
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      if (error.code === "not_found") return onDone();
      setRefused(error);
      setBusy(false);
    }
  };
  return (
    <Dialog
      isOpen
      role="alertdialog"
      locked={busy}
      onOpenChange={(open) => !open && onClose()}
      title={
        <Trans id="recurring.delete.title">
          Delete <DirText>{name}</DirText>?
        </Trans>
      }
    >
      <DeleteBody
        rule={rule}
        busy={busy}
        refused={refused}
        onClose={onClose}
        onConfirm={() => void confirm()}
        onReload={onReload}
      />
    </Dialog>
  );
}

function useResume(workspace: string, rule: Rule, onResumed: (saved: Rule) => void) {
  const [resuming, setResuming] = useState(false);
  const [failure, setFailure] = useState<ApiError | null>(null);
  const [post] = useState(keyedPost);
  const resume = async () => {
    setResuming(true);
    setFailure(null);
    try {
      onResumed(
        await post(ruleSchema, `/api/v1/workspaces/${workspace}/recurrence-rules/${rule.id}/resume`, {}),
      );
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      setFailure(error);
      setResuming(false);
    }
  };
  return { resuming, failure, resume };
}

// A viewer sees each change as unavailable with the reason; resume also waits for the server.
function Actions({
  rule,
  canEdit,
  resuming,
  onEdit,
  onPause,
  onResume,
  onDelete,
}: {
  rule: Rule;
  canEdit: boolean;
  resuming: boolean;
  onEdit: () => void;
  onPause: () => void;
  onResume: () => void;
  onDelete: () => void;
}) {
  const { t } = useLingui();
  const online = useOnline();
  const locked = canEdit
    ? {}
    : {
        "aria-disabled": true as const,
        reason: t({
          id: "recurring.read_only",
          message: "You can read recurring posts but cannot change them.",
        }),
      };
  const offline = {
    "aria-disabled": true as const,
    reason: t({ id: "auth.offline", message: "You are offline. This needs the server." }),
  };
  return (
    <div className="flex flex-wrap gap-3">
      <Button data-testid="recurring-edit" onPress={onEdit} {...locked}>
        <Trans id="recurring.edit">Edit</Trans>
      </Button>
      {rule.active ? (
        <Button data-testid="recurring-pause" onPress={onPause} {...locked}>
          <Trans id="recurring.pause">Pause</Trans>
        </Button>
      ) : (
        <Button
          data-testid="recurring-resume"
          busy={resuming}
          onPress={onResume}
          {...(canEdit ? (online ? {} : offline) : locked)}
        >
          <Trans id="recurring.resume">Resume</Trans>
        </Button>
      )}
      {canEdit ? (
        <Button data-testid="recurring-delete" onPress={onDelete}>
          <Trans id="recurring.delete">Delete</Trans>
        </Button>
      ) : null}
    </div>
  );
}

export function RecurrenceCard({
  workspace,
  rule,
  canEdit,
  onEdit,
  onPaused,
  onResumed,
  onRemoved,
  onReload,
}: {
  workspace: string;
  rule: Rule;
  canEdit: boolean;
  onEdit: () => void;
  onPaused: (saved: Rule, removed: number) => void;
  onResumed: (saved: Rule) => void;
  onRemoved: (id: string) => void;
  onReload: () => void;
}) {
  const [asking, setAsking] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const { resuming, failure, resume } = useResume(workspace, rule, onResumed);
  return (
    <li
      data-testid="recurring-card"
      data-rule={rule.id}
      className="flex flex-col gap-3 rounded-md border border-border p-4"
    >
      <div className="flex flex-wrap items-center gap-3">
        <h2 className="font-heading text-lg">
          <DirText>{rule.name}</DirText>
        </h2>
        {rule.active ? null : (
          <span data-testid="recurring-paused" className="rounded-sm bg-highlight px-2 text-sm">
            <Trans id="recurring.paused">Paused</Trans>
          </span>
        )}
      </div>
      {rule.active ? null : (
        <p data-testid="recurring-reason" className="text-text-muted">
          <Reason reason={rule.pause_reason} />
        </p>
      )}
      <Details rule={rule} />
      <p className="text-sm text-text-muted">
        <Trans id="recurring.card.keeps">
          Posts already made keep their content until you save this rule again.
        </Trans>
      </p>
      {failure === null ? null : (
        <ErrorPanel
          focusOnMount
          error={failure}
          what={<Trans id="recurring.resume.failed.what">We could not resume this recurring post</Trans>}
          meaning={<Trans id="recurring.resume.failed.meaning">Nothing was changed. Try again.</Trans>}
        />
      )}
      <Actions
        rule={rule}
        canEdit={canEdit}
        resuming={resuming}
        onEdit={onEdit}
        onPause={() => setAsking(true)}
        onResume={() => void resume()}
        onDelete={() => setDeleting(true)}
      />
      {deleting ? (
        <DeleteDialog
          workspace={workspace}
          rule={rule}
          onClose={() => setDeleting(false)}
          onDone={() => onRemoved(rule.id)}
          onReload={() => {
            setDeleting(false);
            onReload();
          }}
        />
      ) : null}
      {asking ? (
        <PauseDialog
          workspace={workspace}
          rule={rule}
          onClose={() => setAsking(false)}
          onDone={(saved, removed) => {
            setAsking(false);
            onPaused(saved, removed);
          }}
        />
      ) : null}
    </li>
  );
}
