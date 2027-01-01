import { Trans, useLingui } from "@lingui/react/macro";
import { useState } from "react";
import { Checkbox } from "react-aria-components";
import { ApiError, keyedPost, outcomeUnknown, request } from "../../http/client";
import { formatDate } from "../../i18n/i18n";
import { useOnline } from "../../shell/offline-banner";
import { Box } from "../../ui/box";
import { Button } from "../../ui/button";
import { Dialog } from "../../ui/dialog";
import { DirText } from "../../ui/dir-text";
import { ErrorPanel } from "../../ui/error-panel";
import { keepPlace } from "../../ui/keep-place";
import { useFormatPrefs } from "../../ui/localized";
import { Select } from "../../ui/select";
import { TextField } from "../../ui/text-field";
import { UNCONFIRMED } from "../../ui/unconfirmed";
import { browserKnowsZone } from "../../zones/known-zone";
import { UnknownZoneNote } from "../../zones/unknown-zone";
import { ZonePicker } from "../../zones/zone-picker";
import type { Channel } from "../channels/channel-facts";
import {
  draftOf,
  EMPTY_DRAFT,
  type Queue,
  type QueueDraft,
  queueSchema,
  WEEKDAYS,
  weekdayDate,
} from "./queue-data";

type Slots = QueueDraft["slots"];

function SlotRows({ slots, onChange }: { slots: Slots; onChange: (slots: Slots) => void }) {
  const { t } = useLingui();
  const prefs = useFormatPrefs();
  const weekdays = WEEKDAYS.map((day) => ({
    value: String(day),
    label: formatDate(weekdayDate(day), prefs, "UTC", { weekday: "long" }),
  }));
  const change = (at: number, part: Partial<Slots[number]>) =>
    onChange(slots.map((slot, index) => (index === at ? { ...slot, ...part } : slot)));
  return (
    <fieldset className="flex flex-col gap-3">
      <legend className="text-sm font-medium">
        <Trans id="queues.editor.slots">Weekly slots</Trans>
      </legend>
      {slots.map((slot, at) => (
        // The row is its place in the list: a slot has no id before it is saved.
        // biome-ignore lint/suspicious/noArrayIndexKey: see above
        <div ref={keepPlace} key={at} className="flex flex-wrap items-end gap-3" data-testid="queue-slot-row">
          <Select
            label={t({ id: "queues.editor.weekday", message: "Day" })}
            value={String(slot.weekday)}
            options={weekdays}
            onChange={(day) => change(at, { weekday: Number(day) })}
          />
          <TextField
            label={t({ id: "queues.editor.time", message: "Time" })}
            type="time"
            ltr
            value={slot.local_time}
            onChange={(local_time) => change(at, { local_time })}
          />
          <Button onPress={() => onChange(slots.filter((_, index) => index !== at))}>
            <Trans id="queues.editor.remove_slot">Remove slot</Trans>
          </Button>
        </div>
      ))}
      <Button
        data-testid="queue-add-slot"
        onPress={() => onChange([...slots, { weekday: 1, local_time: "09:00" }])}
      >
        <Trans id="queues.editor.add_slot">Add slot</Trans>
      </Button>
    </fieldset>
  );
}

function ChannelBoxes({
  channels,
  chosen,
  onChange,
}: {
  channels: readonly Channel[];
  chosen: string[];
  onChange: (ids: string[]) => void;
}) {
  return (
    <fieldset className="flex flex-col gap-2">
      <legend className="text-sm font-medium">
        <Trans id="queues.editor.channels">Channels</Trans>
      </legend>
      {channels.map((channel) => (
        <Checkbox
          key={channel.id}
          data-testid="queue-channel"
          data-channel={channel.id}
          isSelected={chosen.includes(channel.id)}
          onChange={(on) => onChange(on ? [...chosen, channel.id] : chosen.filter((id) => id !== channel.id))}
          className="group flex min-h-6 pointer-coarse:min-h-11 items-center gap-3 outline-none"
        >
          <Box />
          <DirText>{channel.nickname ?? channel.display_name}</DirText>
        </Checkbox>
      ))}
    </fieldset>
  );
}

function SaveFailure({ error }: { error: ApiError }) {
  if (outcomeUnknown(error)) return <ErrorPanel focusOnMount error={error} {...UNCONFIRMED} />;
  return (
    <ErrorPanel
      focusOnMount
      error={error}
      what={<Trans id="queues.editor.failed.what">We could not save this queue</Trans>}
    />
  );
}

// A saved queue is sent back at the version it was read at, so a change made meanwhile is refused and never overwritten.
function useSave(workspace: string, queue: Queue | null, draft: QueueDraft, onSaved: (saved: Queue) => void) {
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<ApiError | null>(null);
  const [post] = useState(keyedPost);
  const base = `/api/v1/workspaces/${workspace}/queues`;
  const save = async () => {
    setBusy(true);
    setFailure(null);
    try {
      onSaved(
        queue === null
          ? await post(queueSchema, base, draft)
          : await request(queueSchema, `${base}/${queue.id}`, {
              method: "PUT",
              body: { ...draft, version: queue.version },
            }),
      );
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      setFailure(error);
      setBusy(false);
    }
  };
  return { busy, failure, save };
}

export function QueueEditor({
  workspace,
  queue,
  channels,
  zone,
  onClose,
  onSaved,
}: {
  workspace: string;
  /** The queue being changed, or null for a new one. */
  queue: Queue | null;
  channels: readonly Channel[];
  /** The zone a new queue starts in. */
  zone: string;
  onClose: () => void;
  onSaved: (saved: Queue) => void;
}) {
  const { t } = useLingui();
  const online = useOnline();
  const [draft, setDraft] = useState<QueueDraft>(() => (queue === null ? EMPTY_DRAFT(zone) : draftOf(queue)));
  const { busy, failure, save } = useSave(workspace, queue, draft, onSaved);
  const change = (part: Partial<QueueDraft>) => setDraft((now) => ({ ...now, ...part }));
  const filled = draft.name.trim() !== "" && draft.slots.every((slot) => /^\d\d:\d\d$/.test(slot.local_time));
  const ready = filled && browserKnowsZone(draft.tz);
  return (
    <Dialog
      isOpen
      locked={busy}
      onOpenChange={(open) => !open && onClose()}
      title={
        queue === null ? (
          <Trans id="queues.editor.new">New queue</Trans>
        ) : (
          <Trans id="queues.editor.edit">Edit queue</Trans>
        )
      }
    >
      <div className="flex flex-col gap-4" data-testid="queue-editor">
        <TextField
          label={t({ id: "queues.editor.name", message: "Name" })}
          testId="queue-name"
          value={draft.name}
          onChange={(name) => change({ name })}
          maxLength={80}
        />
        <ZonePicker
          label={t({ id: "queues.editor.zone", message: "Time zone" })}
          value={draft.tz}
          onChange={(tz) => change({ tz })}
        />
        <UnknownZoneNote zone={draft.tz} />
        <SlotRows slots={draft.slots} onChange={(slots) => change({ slots })} />
        <ChannelBoxes
          channels={channels}
          chosen={draft.channel_ids}
          onChange={(ids) => change({ channel_ids: ids })}
        />
        {failure === null ? null : <SaveFailure error={failure} />}
        <div className="flex flex-wrap justify-end gap-3">
          <Button onPress={onClose} aria-disabled={busy}>
            <Trans id="queues.editor.cancel">Cancel</Trans>
          </Button>
          <Button
            rank="primary"
            data-testid="queue-save"
            busy={busy}
            aria-disabled={!ready || busy || !online}
            {...(online
              ? {}
              : { reason: t({ id: "auth.offline", message: "You are offline. This needs the server." }) })}
            {...(ready ? { onPress: () => void save() } : {})}
          >
            <Trans id="queues.editor.save">Save queue</Trans>
          </Button>
        </div>
      </div>
    </Dialog>
  );
}
