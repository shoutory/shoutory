import { plural } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { type DstNote, dstNote, nextOccurrences, type Slot } from "@shoutory/core/queue";
import { useEffect, useState } from "react";
import { ApiError, keyedPost, request } from "../../http/client";
import { formatDate, formatNumber } from "../../i18n/i18n";
import { useOnline } from "../../shell/offline-banner";
import { Button } from "../../ui/button";
import { Dialog } from "../../ui/dialog";
import { DirText } from "../../ui/dir-text";
import { ErrorPanel } from "../../ui/error-panel";
import { useFormatPrefs } from "../../ui/localized";
import { ensureTemporal } from "../../zones/zone-pair";
import { cityOf } from "../../zones/zone-picker";
import { type Impact, impactSchema, type Queue, queueSchema, weekdayDate } from "./queue-data";

const PREVIEW = 10;

// The browser has no Temporal until the polyfill is in; a failed load reaches the router's error page.
function useTemporal(): boolean {
  const [ready, setReady] = useState(false);
  const [failure, setFailure] = useState<unknown>(null);
  useEffect(() => {
    ensureTemporal().then(() => setReady(true), setFailure);
  }, []);
  if (failure !== null) throw failure;
  return ready;
}

const slotsOf = (queue: Queue): Slot[] =>
  queue.slots.map((slot) => ({ weekday: slot.weekday, localTime: slot.local_time }));

const WHEN = {
  weekday: "short",
  day: "numeric",
  month: "short",
  hour: "2-digit",
  minute: "2-digit",
} as const;

// The next ten times the queue posts, in the queue's zone with the UTC instant on hover, and the note for a clock change
// that falls inside them.
function PreviewTime({ instant, zone }: { instant: string; zone: string }) {
  const prefs = useFormatPrefs();
  const { t } = useLingui();
  const utc = formatDate(new Date(instant), prefs, "UTC", WHEN);
  return (
    <time dateTime={instant} title={t({ id: "queues.preview.utc", message: `UTC ${utc}` })}>
      {formatDate(new Date(instant), prefs, zone, WHEN)}
    </time>
  );
}

function DstNoteLine({ note }: { note: DstNote }) {
  const prefs = useFormatPrefs();
  const { t } = useLingui();
  const { localTime } = note;
  const moved = formatDate(new Date(note.instant), prefs, "UTC", WHEN);
  return (
    <p data-testid="queue-dst-note" className="text-sm text-text-muted">
      {t({
        id: "queues.preview.dst",
        message: `Your next DST change moves ${localTime} to ${moved} UTC; the slot stays at ${localTime} local`,
      })}
    </p>
  );
}

function Preview({ queue }: { queue: Queue }) {
  const ready = useTemporal();
  if (!ready) return null;
  const from = new Date().toISOString();
  const instants = nextOccurrences(slotsOf(queue), queue.tz, from, PREVIEW);
  if (instants.length === 0) {
    return (
      <p data-testid="queue-preview-empty" className="text-text-muted">
        <Trans id="queues.preview.none">Add slots to see when this queue posts.</Trans>
      </p>
    );
  }
  const note = dstNote(slotsOf(queue), queue.tz, from, PREVIEW);
  return (
    <div className="flex flex-col gap-2">
      <ol data-testid="queue-preview" className="flex flex-col gap-1">
        {instants.map((instant) => (
          <li key={instant}>
            <PreviewTime instant={instant} zone={queue.tz} />
          </li>
        ))}
      </ol>
      {note === null ? null : <DstNoteLine note={note} />}
    </div>
  );
}

function Slots({ queue }: { queue: Queue }) {
  const prefs = useFormatPrefs();
  return (
    <ul className="flex flex-wrap gap-2">
      {[...queue.slots]
        .sort((a, b) => a.weekday - b.weekday || a.local_time.localeCompare(b.local_time))
        .map((slot) => (
          <li key={`${slot.weekday} ${slot.local_time}`}>
            {formatDate(weekdayDate(slot.weekday), prefs, "UTC", { weekday: "short" })}{" "}
            <bdi dir="ltr">
              {formatNumber(Number(slot.local_time.slice(0, 2)), prefs, { minimumIntegerDigits: 2 })}:
              {formatNumber(Number(slot.local_time.slice(3, 5)), prefs, { minimumIntegerDigits: 2 })}
            </bdi>
          </li>
        ))}
    </ul>
  );
}

type Step =
  | { name: "loading" }
  | { name: "failed"; error: ApiError }
  | { name: "ready"; impact: Impact; busy: boolean; refused: ApiError | null };

function useImpact(
  workspace: string,
  queue: Queue,
  action: "pause" | "resume",
  onDone: (saved: Queue) => void,
) {
  const [step, setStep] = useState<Step>({ name: "loading" });
  const [post] = useState(keyedPost);
  const base = `/api/v1/workspaces/${workspace}/queues/${queue.id}`;
  useEffect(() => {
    let live = true;
    request(impactSchema, `${base}/impact`).then(
      (impact) => live && setStep({ name: "ready", impact, busy: false, refused: null }),
      (error: unknown) => {
        if (!(error instanceof ApiError)) throw error;
        if (live) setStep({ name: "failed", error });
      },
    );
    return () => {
      live = false;
    };
  }, [base]);

  const confirm = async (impact: Impact) => {
    setStep({ name: "ready", impact, busy: true, refused: null });
    try {
      onDone(await post(queueSchema, `${base}/${action}`, {}));
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      setStep({ name: "ready", impact, busy: false, refused: error });
    }
  };
  return { step, confirm };
}

// Pause and resume both show what they change first: how many posts are held, and on resume which become Missed.
function ImpactDialog({
  workspace,
  queue,
  action,
  onClose,
  onDone,
}: {
  workspace: string;
  queue: Queue;
  action: "pause" | "resume";
  onClose: () => void;
  onDone: (saved: Queue) => void;
}) {
  const { step, confirm } = useImpact(workspace, queue, action, onDone);
  const { name } = queue;
  return (
    <Dialog
      isOpen
      role="alertdialog"
      locked={step.name === "ready" && step.busy}
      onOpenChange={(open) => !open && onClose()}
      title={
        action === "pause" ? (
          <Trans id="queues.pause.title">
            Pause <DirText>{name}</DirText>?
          </Trans>
        ) : (
          <Trans id="queues.resume.title">
            Resume <DirText>{name}</DirText>?
          </Trans>
        )
      }
    >
      {step.name === "loading" ? (
        <p role="status">
          <Trans id="queues.impact.loading">Checking what this changes</Trans>
        </p>
      ) : null}
      {step.name === "failed" ? (
        <ErrorPanel
          error={step.error}
          what={<Trans id="queues.impact.failed.what">We could not check what this changes</Trans>}
          meaning={
            <Trans id="queues.impact.failed.meaning">Nothing was changed. Close this and try again.</Trans>
          }
        />
      ) : null}
      {step.name === "ready" ? (
        <ImpactBody
          impact={step.impact}
          action={action}
          busy={step.busy}
          refused={step.refused}
          onClose={onClose}
          onConfirm={() => void confirm(step.impact)}
        />
      ) : null}
    </Dialog>
  );
}

function ImpactBody({
  impact,
  action,
  busy,
  refused,
  onClose,
  onConfirm,
}: {
  impact: Impact;
  action: "pause" | "resume";
  busy: boolean;
  refused: ApiError | null;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const { t } = useLingui();
  const online = useOnline();
  const held = impact.held;
  const shown = formatNumber(held, useFormatPrefs());
  return (
    <div className="flex flex-col gap-3" data-testid="queue-impact">
      <p>
        {t({
          id: "queues.impact.held",
          message: plural(held, {
            0: "No posts are scheduled in this queue.",
            one: "1 post is scheduled in this queue.",
            other: `${shown} posts are scheduled in this queue.`,
          }),
        })}
      </p>
      <p>
        {action === "pause" ? (
          <Trans id="queues.pause.effect">
            While paused they stay Scheduled with a "Queue paused" label and do not publish.
          </Trans>
        ) : (
          <Trans id="queues.resume.effect">
            Resuming never publishes late. A post whose time has passed by more than the lateness window
            becomes Missed.
          </Trans>
        )}
      </p>
      {action === "resume" && impact.would_miss.length > 0 ? <MissList impact={impact} /> : null}
      {refused === null ? null : (
        <ErrorPanel
          focusOnMount
          error={refused}
          what={<Trans id="queues.impact.refused.what">We could not change this queue</Trans>}
          meaning={<Trans id="queues.impact.refused.meaning">Nothing was changed. Try again.</Trans>}
        />
      )}
      <div className="flex flex-wrap justify-end gap-3">
        <Button onPress={onClose}>
          <Trans id="queues.impact.cancel">Cancel</Trans>
        </Button>
        <Button
          data-testid="queue-impact-confirm"
          busy={busy}
          aria-disabled={!online}
          {...(online
            ? {}
            : { reason: t({ id: "auth.offline", message: "You are offline. This needs the server." }) })}
          onPress={onConfirm}
        >
          {action === "pause" ? (
            <Trans id="queues.pause.confirm">Pause queue</Trans>
          ) : (
            <Trans id="queues.resume.confirm">Resume queue</Trans>
          )}
        </Button>
      </div>
    </div>
  );
}

function MissList({ impact }: { impact: Impact }) {
  const prefs = useFormatPrefs();
  const shown = formatNumber(impact.would_miss.length, prefs);
  return (
    <div data-testid="queue-would-miss">
      <p>
        <Trans id="queues.resume.miss">Posts that become Missed ({shown}):</Trans>
      </p>
      <ul className="list-disc ps-5">
        {impact.would_miss.map((row) => (
          <li key={row.variant_id}>
            <time dateTime={row.due_at}>{formatDate(new Date(row.due_at), prefs, "UTC", WHEN)} UTC</time>
          </li>
        ))}
      </ul>
      {impact.truncated ? (
        <p className="text-sm text-text-muted">
          <Trans id="queues.resume.miss_more">and more</Trans>
        </p>
      ) : null}
    </div>
  );
}

export function QueueCard({
  workspace,
  queue,
  canEdit,
  onEdit,
  onChanged,
}: {
  workspace: string;
  queue: Queue;
  canEdit: boolean;
  onEdit: () => void;
  onChanged: (saved: Queue) => void;
}) {
  const { i18n } = useLingui();
  const [asking, setAsking] = useState<"pause" | "resume" | null>(null);
  const city = cityOf(queue.tz, i18n.locale === "ar" ? "ar" : "en");
  return (
    <li
      data-testid="queue-card"
      data-queue={queue.id}
      className="flex flex-col gap-3 rounded-md border border-border p-4"
    >
      <div className="flex flex-wrap items-center gap-3">
        <h2 className="font-heading text-lg">
          <DirText>{queue.name}</DirText>
        </h2>
        {queue.paused ? (
          <span data-testid="queue-paused" className="rounded-sm bg-highlight px-2 text-sm">
            <Trans id="queues.paused">Queue paused</Trans>
          </span>
        ) : null}
      </div>
      <p className="text-sm text-text-muted">
        <Trans id="queues.zone">Time zone: {city}</Trans>
      </p>
      <Slots queue={queue} />
      <Preview queue={queue} />
      {canEdit ? (
        <div className="flex flex-wrap gap-3">
          <Button data-testid="queue-edit" onPress={onEdit}>
            <Trans id="queues.edit">Edit slots</Trans>
          </Button>
          <Button data-testid="queue-toggle" onPress={() => setAsking(queue.paused ? "resume" : "pause")}>
            {queue.paused ? <Trans id="queues.resume">Resume</Trans> : <Trans id="queues.pause">Pause</Trans>}
          </Button>
        </div>
      ) : null}
      {asking === null ? null : (
        <ImpactDialog
          workspace={workspace}
          queue={queue}
          action={asking}
          onClose={() => setAsking(null)}
          onDone={(saved) => {
            setAsking(null);
            onChanged(saved);
          }}
        />
      )}
    </li>
  );
}
