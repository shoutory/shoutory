import { plural } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { recurrenceCreateInput } from "@shoutory/core/time/rrule";
import { useState } from "react";
import { Checkbox } from "react-aria-components";
import { ApiError, keyedPost, request } from "../../http/client";
import { formatDate, formatNumber } from "../../i18n/i18n";
import { useOnline } from "../../shell/offline-banner";
import { Box } from "../../ui/box";
import { Button } from "../../ui/button";
import { Choice, Choices } from "../../ui/choices";
import { Dialog } from "../../ui/dialog";
import { ErrorPanel } from "../../ui/error-panel";
import { LoadingStatus } from "../../ui/loading-status";
import { useFormatPrefs } from "../../ui/localized";
import { Select } from "../../ui/select";
import { TextField } from "../../ui/text-field";
import { browserKnowsZone } from "../../zones/known-zone";
import { UnknownZoneNote } from "../../zones/unknown-zone";
import { useTemporal } from "../../zones/zone-pair";
import { ZonePicker } from "../../zones/zone-picker";
import {
  blankDraft,
  bodyOf,
  type DraftRow,
  draftOfRule,
  type End,
  type Freq,
  type Rule,
  type RuleDraft,
  ruleSchema,
  savedSchema,
  textOf,
  todayIn,
  WEEKDAYS,
  weekdayDate,
} from "./recurrence-data";
import { Preview } from "./recurrence-preview";

const FREQS: readonly Freq[] = ["DAILY", "WEEKLY", "MONTHLY"];

function WeekdayBoxes({ chosen, onChange }: { chosen: number[]; onChange: (days: number[]) => void }) {
  const prefs = useFormatPrefs();
  return (
    <fieldset className="flex flex-wrap gap-3">
      <legend className="text-sm font-medium">
        <Trans id="recurring.editor.weekdays">On these days</Trans>
      </legend>
      {WEEKDAYS.map((day) => (
        <Checkbox
          key={day}
          isSelected={chosen.includes(day)}
          onChange={(on) => onChange(on ? [...chosen, day] : chosen.filter((one) => one !== day))}
          className="group flex min-h-6 pointer-coarse:min-h-11 items-center gap-2 outline-none"
        >
          <Box />
          {formatDate(weekdayDate(day), prefs, "UTC", { weekday: "short" })}
        </Checkbox>
      ))}
    </fieldset>
  );
}

function EndRule({ draft, change }: { draft: RuleDraft; change: (part: Partial<RuleDraft>) => void }) {
  const { t } = useLingui();
  return (
    <div className="flex flex-col gap-3">
      <Choices
        label={<Trans id="recurring.editor.end">Ends</Trans>}
        value={draft.end}
        onChange={(end) => change({ end: end as End })}
      >
        <Choice value="never" testId="recurring-end-never">
          <Trans id="recurring.editor.end.never">Never</Trans>
        </Choice>
        <Choice value="on" testId="recurring-end-on">
          <Trans id="recurring.editor.end.on">On a date</Trans>
        </Choice>
        <Choice value="after" testId="recurring-end-after">
          <Trans id="recurring.editor.end.after">After a number of times</Trans>
        </Choice>
      </Choices>
      {draft.end === "on" ? (
        <TextField
          label={t({ id: "recurring.editor.end_date", message: "Last date" })}
          type="date"
          ltr
          value={draft.endDate}
          onChange={(endDate) => change({ endDate })}
        />
      ) : null}
      {draft.end === "after" ? (
        <TextField
          label={t({ id: "recurring.editor.end_count", message: "Number of times (1 to 999)" })}
          type="number"
          placeholder={t({ id: "recurring.ph.end_count", message: "10" })}
          ltr
          value={draft.endCount}
          onChange={(endCount) => change({ endCount })}
        />
      ) : null}
    </div>
  );
}

function RepeatFields({ draft, change }: { draft: RuleDraft; change: (part: Partial<RuleDraft>) => void }) {
  const { t } = useLingui();
  const names: Record<Freq, string> = {
    DAILY: t({ id: "recurring.editor.freq.daily", message: "Daily" }),
    WEEKLY: t({ id: "recurring.editor.freq.weekly", message: "Weekly" }),
    MONTHLY: t({ id: "recurring.editor.freq.monthly", message: "Monthly" }),
  };
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-end gap-3">
        <Select
          label={t({ id: "recurring.editor.repeat", message: "Repeat" })}
          testId="recurring-freq"
          value={draft.freq}
          options={FREQS.map((value) => ({ value, label: names[value] }))}
          onChange={(freq) => change({ freq: freq as Freq })}
        />
        <TextField
          label={t({ id: "recurring.editor.interval", message: "Every (1 to 99)" })}
          testId="recurring-interval"
          placeholder={t({ id: "recurring.ph.interval", message: "2" })}
          type="number"
          ltr
          value={draft.interval}
          onChange={(interval) => change({ interval })}
        />
      </div>
      {draft.freq === "WEEKLY" ? (
        <WeekdayBoxes chosen={draft.weekdays} onChange={(weekdays) => change({ weekdays })} />
      ) : null}
      {draft.freq === "MONTHLY" ? (
        <TextField
          label={t({
            id: "recurring.editor.monthdays",
            message: "Days of the month (1 to 31, or -1 for the last day, separated by commas)",
          })}
          testId="recurring-monthdays"
          placeholder={t({ id: "recurring.ph.monthdays", message: "1, 15, -1" })}
          ltr
          value={draft.monthDays}
          onChange={(monthDays) => change({ monthDays })}
        />
      ) : null}
    </div>
  );
}

function TemplatePicker({
  drafts,
  reading,
  current,
  onChange,
}: {
  drafts: readonly DraftRow[];
  /** Reads the drafts again while they are still on their way, so none can be called missing yet; else null. */
  reading: (() => void) | null;
  current: string;
  onChange: (id: string) => void;
}) {
  const { t } = useLingui();
  const own = drafts.some((row) => row.id === current)
    ? []
    : [
        {
          value: current,
          label: t({ id: "recurring.editor.template.current", message: "The draft it uses now" }),
        },
      ];
  const named = drafts.map((row) => ({
    value: row.id,
    label:
      (row.excerpt ?? "").slice(0, 60) ||
      t({ id: "recurring.editor.template.blank", message: "Draft with no text" }),
  }));
  const options = [...own, ...named].filter((option) => option.value !== "");
  if (options.length === 0 && reading !== null) {
    const label = <Trans id="recurring.editor.drafts_loading">Loading your drafts</Trans>;
    return <LoadingStatus shape="rows" label={label} retry={reading} />;
  }
  if (options.length === 0) {
    return (
      <p data-testid="recurring-no-drafts" role="status" className="text-text-muted">
        <Trans id="recurring.editor.no_drafts">
          There is no draft to repeat. Save a draft in the composer first.
        </Trans>
      </p>
    );
  }
  return (
    <Select
      label={t({ id: "recurring.editor.template", message: "Draft to repeat" })}
      testId="recurring-template"
      value={current}
      options={options}
      onChange={onChange}
    />
  );
}

function SaveFailure({ error }: { error: ApiError }) {
  return (
    <ErrorPanel
      focusOnMount
      error={error}
      what={<Trans id="recurring.editor.failed.what">We could not save this recurring post</Trans>}
    />
  );
}

export interface Saved {
  rule: Rule;
  /** The scheduled posts an edit replaced; null for a new rule. */
  replaced: number | null;
}

// A saved rule is sent back at the version it was read at, so a change made meanwhile is refused and never overwritten.
function useSave(
  workspace: string,
  rule: Rule | null,
  draft: RuleDraft,
  onSaved: (saved: Saved) => void,
  onExists: () => void,
) {
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<ApiError | null>(null);
  const [post] = useState(keyedPost);
  const base = `/api/v1/workspaces/${workspace}/recurrence-rules`;
  const save = async () => {
    setBusy(true);
    setFailure(null);
    try {
      if (rule === null) {
        onSaved({ rule: await post(ruleSchema, base, bodyOf(draft)), replaced: null });
      } else {
        const done = await request(savedSchema, `${base}/${rule.id}`, {
          method: "PUT",
          body: { ...bodyOf(draft), version: rule.version },
        });
        const { replaced, ...saved } = done;
        onSaved({ rule: saved, replaced });
      }
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      // An identical rule was made already, maybe by this very request: the list is read again to show it.
      if (error.details?.reason === "recurrence_exists") onExists();
      setFailure(error);
      setBusy(false);
    }
  };
  return { busy, failure, save };
}

function ReplaceCount({ count }: { count: number }) {
  const { t } = useLingui();
  const shown = formatNumber(count, useFormatPrefs());
  return (
    <p data-testid="recurring-replace-count">
      {t({
        id: "recurring.editor.replace",
        message: plural(count, {
          0: "No scheduled posts will be replaced. Posts you edited or moved are kept.",
          one: "1 scheduled post will be replaced. Posts you edited or moved are kept.",
          other: `${shown} scheduled posts will be replaced. Posts you edited or moved are kept.`,
        }),
      })}
    </p>
  );
}

interface EditorProps {
  workspace: string;
  /** The rule being changed, or null for a new one. */
  rule: Rule | null;
  drafts: readonly DraftRow[];
  readingDrafts: (() => void) | null;
  /** The zone a new rule starts in. */
  zone: string;
  onClose: () => void;
  onSaved: (saved: Saved) => void;
  /** An identical rule exists already: the caller reads its list again. */
  onExists: () => void;
}

// The form reads and checks dates, so it waits for `Temporal`.
export function RecurrenceEditor(props: EditorProps) {
  const ready = useTemporal();
  return ready ? <EditorBody {...props} /> : null;
}

// The wall time, the start date and the zone the time is in.
function WhenFields({ draft, change }: { draft: RuleDraft; change: (part: Partial<RuleDraft>) => void }) {
  const { t } = useLingui();
  return (
    <>
      <div className="flex flex-wrap items-end gap-3">
        <TextField
          label={t({ id: "recurring.editor.time", message: "Time" })}
          testId="recurring-time"
          type="time"
          ltr
          value={draft.time}
          onChange={(time) => change({ time })}
        />
        <TextField
          label={t({ id: "recurring.editor.start", message: "Starts on" })}
          testId="recurring-start"
          type="date"
          ltr
          value={draft.startsOn}
          onChange={(startsOn) => change({ startsOn })}
        />
      </div>
      <ZonePicker
        label={t({ id: "recurring.editor.zone", message: "Time zone" })}
        value={draft.tz}
        onChange={(tz) => change({ tz })}
      />
      <UnknownZoneNote zone={draft.tz} />
    </>
  );
}

/** Why the rule cannot be saved yet; offline first, since nothing else helps there. */
function useHeld(online: boolean, ready: boolean): string | undefined {
  const { t } = useLingui();
  if (!online) return t({ id: "auth.offline", message: "You are offline. This needs the server." });
  if (ready) return undefined;
  return t({ id: "recurring.editor.incomplete", message: "Complete the fields above first." });
}

function EditorBody(props: EditorProps) {
  const { workspace, rule, drafts, zone, onClose, onSaved, onExists } = props;
  const { t } = useLingui();
  const online = useOnline();
  // One instant for as long as the form is open, so typing in it never moves the dates it previews.
  const [from] = useState(() => new Date().toISOString());
  const [draft, setDraft] = useState<RuleDraft>(() =>
    rule === null ? blankDraft(zone, todayIn(zone), drafts[0]?.id ?? "") : draftOfRule(rule),
  );
  const { busy, failure, save } = useSave(workspace, rule, draft, onSaved, onExists);
  const change = (part: Partial<RuleDraft>) => setDraft((now) => ({ ...now, ...part }));
  const known = browserKnowsZone(draft.tz);
  const ready = known && recurrenceCreateInput.safeParse(bodyOf(draft)).success;
  const held = useHeld(online, ready);
  return (
    <Dialog
      isOpen
      locked={busy}
      onOpenChange={(open) => !open && onClose()}
      title={
        rule === null ? (
          <Trans id="recurring.editor.new">New recurring post</Trans>
        ) : (
          <Trans id="recurring.editor.edit">Edit recurring post</Trans>
        )
      }
    >
      <div className="flex flex-col gap-4" data-testid="recurring-editor">
        <TextField
          label={t({ id: "recurring.editor.name", message: "Name" })}
          testId="recurring-name"
          value={draft.name}
          onChange={(name) => change({ name })}
          maxLength={80}
        />
        <TemplatePicker
          drafts={drafts}
          reading={props.readingDrafts}
          current={draft.template}
          onChange={(template) => change({ template })}
        />
        <RepeatFields draft={draft} change={change} />
        <WhenFields draft={draft} change={change} />
        <EndRule draft={draft} change={change} />
        {ready ? (
          <Preview
            from={from}
            rule={{ rule: textOf(draft), startsOn: draft.startsOn, time: draft.time, tz: draft.tz }}
          />
        ) : null}
        {rule === null ? null : <ReplaceCount count={rule.replaceable_count} />}
        {failure === null ? null : <SaveFailure error={failure} />}
        <div className="flex flex-wrap justify-end gap-3">
          <Button onPress={onClose} aria-disabled={busy}>
            <Trans id="recurring.editor.cancel">Cancel</Trans>
          </Button>
          <Button
            rank="primary"
            data-testid="recurring-save"
            busy={busy}
            aria-disabled={!ready || busy || !online}
            {...(held === undefined ? {} : { reason: held })}
            {...(ready ? { onPress: () => void save() } : {})}
          >
            <Trans id="recurring.editor.save">Save recurring post</Trans>
          </Button>
        </div>
      </div>
    </Dialog>
  );
}
