import { Trans, useLingui } from "@lingui/react/macro";
import { useEffect, useId, useState } from "react";
import { Link } from "react-router";
import { z } from "zod";
import { ApiError, keyedPost, request } from "../../http/client";
import { formatDate } from "../../i18n/i18n";
import { refusalText } from "../../i18n/reason-words";
import { Button } from "../../ui/button";
import { Choice, Choices } from "../../ui/choices";
import { Dialog } from "../../ui/dialog";
import { DirText } from "../../ui/dir-text";
import { LoadingStatus } from "../../ui/loading-status";
import { useFormatPrefs } from "../../ui/localized";
import { Select } from "../../ui/select";
import { TextField } from "../../ui/text-field";
import { cityOf } from "../../zones/zone-picker";
import { LinkNote } from "../links/link-note";
import { keptLong } from "../links/links-data";
import { refusalWords } from "../posts/post-words";
import { addedSchema, freeSlotsSchema, type Queue, queueSchema } from "../queues/queue-data";
import { unlessStale, versionHeader } from "./composer-data";
import type { PublishProps } from "./publish-bar";
import { AskBox, Reviewers } from "./send-for-approval";

// Type only: the publish bar renders this component, and nothing runs from it here.

const queueList = z.array(queueSchema);
const WHEN = {
  weekday: "short",
  day: "numeric",
  month: "short",
  hour: "2-digit",
  minute: "2-digit",
} as const;

type Mode = "next" | "pick" | "date";
type Added = z.infer<typeof addedSchema>;

// What the server told: the slot shown after an add is its answer, never the peek that offered it.
function useQueues(workspace: string) {
  const [state, setState] = useState<
    { name: "loading" } | { name: "failed" } | { name: "done"; list: Queue[] }
  >({
    name: "loading",
  });
  useEffect(() => {
    let live = true;
    request(queueList, `/api/v1/workspaces/${workspace}/queues`).then(
      (list) => live && setState({ name: "done", list }),
      (error: unknown) => {
        if (!(error instanceof ApiError)) throw error;
        if (live) setState({ name: "failed" });
      },
    );
    return () => {
      live = false;
    };
  }, [workspace]);
  return state;
}

function useOffered(workspace: string, queue: string | null, postId: string, wanted: boolean) {
  const [offered, setOffered] = useState<{ slots: string[]; none: boolean } | null>(null);
  useEffect(() => {
    if (queue === null || !wanted) return;
    let live = true;
    setOffered(null);
    request(
      freeSlotsSchema,
      `/api/v1/workspaces/${workspace}/queues/${queue}/free-slots?post_id=${postId}`,
    ).then(
      (answer) => live && setOffered({ slots: answer.slots, none: false }),
      (error: unknown) => {
        if (!(error instanceof ApiError)) throw error;
        if (live) setOffered({ slots: [], none: error.details?.reason === "no_free_slot" });
      },
    );
    return () => {
      live = false;
    };
  }, [workspace, queue, postId, wanted]);
  return offered;
}

function Result({ added, queue, zone }: { added: Added; queue: Queue; zone: string }) {
  const prefs = useFormatPrefs();
  const { name } = queue;
  const at = added.slot_at ?? added.due_at;
  const when =
    at === null ? "" : formatDate(new Date(at), prefs, added.slot_at === null ? zone : queue.tz, WHEN);
  return (
    <p role="status" data-testid="queue-added" data-slot={added.slot_at === null ? "none" : "slot"}>
      {added.slot_at === null ? (
        <Trans id="composer.queue.added_date">
          Scheduled in <DirText>{name}</DirText> at {when}. This is the time you picked, not a slot.
        </Trans>
      ) : (
        <Trans id="composer.queue.added_slot">
          Added to <DirText>{name}</DirText>, slot {when}.
        </Trans>
      )}
      {added.outcome === "needs_approval" ? (
        <span className="block">
          <Trans id="composer.queue.waits">It waits for approval before it goes out.</Trans>
        </span>
      ) : null}
    </p>
  );
}

function Failure({
  error,
  slotNamed,
  workspace,
}: {
  error: ApiError;
  slotNamed: boolean;
  workspace: string;
}) {
  const reason = error.details?.reason;
  if (reason === "no_free_slot" && slotNamed) {
    return (
      <p role="alert" data-testid="queue-slot-taken">
        <Trans id="composer.queue.slot_taken">That slot was just taken. Choose another slot.</Trans>
      </p>
    );
  }
  if (reason === "no_free_slot") {
    return (
      <p role="alert" data-testid="queue-no-slot">
        <Trans id="composer.queue.no_slot">No free slot in the next 60 days.</Trans>{" "}
        <Link to={`/w/${workspace}/queues`} className="link-alone">
          <Trans id="composer.queue.add_slots">Add slots</Trans>
        </Link>
      </p>
    );
  }
  const words = refusalWords(error);
  return (
    <div role="alert" data-testid="queue-add-failed" data-reason={reason ?? error.code}>
      <p>{words.what}</p>
      <p>{refusalText(error, words.meaning)}</p>
    </div>
  );
}

// The next free slot needs only the queue; a chosen date or slot is named too.
function queueBody(queueId: string, mode: Mode, slot: string | null, local: string, asking: boolean) {
  return {
    queue_id: queueId,
    ...(mode === "date" ? { local_due: local } : {}),
    ...(mode === "pick" && slot !== null ? { slot_at: slot } : {}),
    ...(asking ? { require_approval: true } : {}),
  };
}

function useAdd(
  props: PublishProps,
  chosen: Queue | undefined,
  mode: Mode,
  slot: string | null,
  local: string,
  asking: boolean,
) {
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<ApiError | null>(null);
  const [added, setAdded] = useState<Added | null>(null);
  const [post] = useState(keyedPost);
  const postId = props.postId ?? "";
  const add = async () => {
    if (chosen === undefined) return;
    setBusy(true);
    setFailure(null);
    const body = queueBody(chosen.id, mode, slot, local, asking);
    try {
      if (!(await props.saveNow(true))) return setBusy(false);
      const headers = versionHeader(props.version());
      const path = `/api/v1/workspaces/${props.workspace}/posts/${postId}/queue`;
      const done = await post(addedSchema, path, body, { headers }).catch(unlessStale(props.onStale));
      if (!done) return setBusy(false);
      setAdded(done);
      props.onChanged();
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      setFailure(error);
      setBusy(false);
    }
  };
  return { add, busy, failure, added };
}

function QueueChoice({
  queues,
  value,
  onChange,
  workspace,
}: {
  queues: ReturnType<typeof useQueues>;
  value: string | null;
  onChange: (queue: string) => void;
  workspace: string;
}) {
  const { t } = useLingui();
  if (queues.name === "loading") {
    return <LoadingStatus shape="form" label={<Trans id="system.loading">Loading</Trans>} />;
  }
  if (queues.name === "failed") {
    return (
      <p role="alert">
        <Trans id="composer.queue.load_failed">We could not load the queues.</Trans>
      </p>
    );
  }
  if (queues.list.length === 0) {
    return (
      <p data-testid="queue-none">
        <Trans id="composer.queue.none">There are no queues yet.</Trans>{" "}
        <Link to={`/w/${workspace}/queues`} className="link-alone">
          <Trans id="composer.queue.make">Make a queue</Trans>
        </Link>
      </p>
    );
  }
  return (
    <Select
      label={t({ id: "composer.queue.queue", message: "Queue" })}
      testId="queue-choose"
      value={value ?? ""}
      onChange={onChange}
      options={queues.list.map((one) => ({ value: one.id, label: one.name }))}
    />
  );
}

/** The "Send for approval" box of the schedule section, which the queue shares. */
interface Ask {
  asking: boolean;
  setAsking: (asking: boolean) => void;
}

function Panel({
  props,
  ask,
  onClose,
}: {
  props: PublishProps;
  ask: Ask;
  onClose: (changed: boolean) => void;
}) {
  const { t } = useLingui();
  const queues = useQueues(props.workspace);
  const [queue, setQueue] = useState<string | null>(null);
  const [mode, setMode] = useState<Mode>("next");
  const [slot, setSlot] = useState<string | null>(null);
  const [local, setLocal] = useState("");
  const chosen = queues.name === "done" ? queues.list.find((one) => one.id === queue) : undefined;
  const offered = useOffered(props.workspace, queue, props.postId ?? "", mode !== "date");
  const { canAsk, reviewers } = props.approval;
  const listId = useId();
  const describedBy = ask.asking && reviewers ? listId : undefined;
  const { add, busy, failure, added } = useAdd(props, chosen, mode, slot, local, ask.asking);
  const missing = useMissing(chosen !== undefined, mode, slot, local);

  if (added !== null && chosen !== undefined) {
    return (
      <div className="flex flex-col gap-3">
        <Result added={added} queue={chosen} zone={props.zone} />
        <LinkNote count={keptLong(added.warnings)} />
        <Button onPress={() => onClose(true)}>
          <Trans id="composer.queue.done">Done</Trans>
        </Button>
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-4" data-testid="queue-add-panel">
      <QueueChoice queues={queues} value={queue} onChange={setQueue} workspace={props.workspace} />
      <Choices
        label={t({ id: "composer.queue.how", message: "When" })}
        value={mode}
        onChange={(next) => setMode(next as Mode)}
      >
        <Choice value="next" testId="queue-mode-next">
          <Trans id="composer.queue.mode_next">Next free slot</Trans>
        </Choice>
        <Choice value="pick" testId="queue-mode-pick">
          <Trans id="composer.queue.mode_pick">Choose another slot</Trans>
        </Choice>
        <Choice value="date" testId="queue-mode-date">
          <Trans id="composer.queue.mode_date">A time of my own (not a slot)</Trans>
        </Choice>
      </Choices>
      {mode !== "date" && chosen !== undefined && offered !== null ? (
        <SlotList
          offered={offered}
          queue={chosen}
          mode={mode}
          slot={slot}
          onSlot={setSlot}
          workspace={props.workspace}
        />
      ) : null}
      {mode === "date" ? <OwnTime zone={props.zone} value={local} onChange={setLocal} /> : null}
      {canAsk ? <AskBox checked={ask.asking} onChange={ask.setAsking} describedBy={describedBy} /> : null}
      {failure === null ? null : (
        <Failure error={failure} slotNamed={mode === "pick"} workspace={props.workspace} />
      )}
      <PanelButtons missing={missing} busy={busy} onAdd={add} onClose={() => onClose(false)} />
      <Reviewers steps={ask.asking ? reviewers : undefined} id={listId} />
    </div>
  );
}

// A time that is not a slot is read in the workspace's zone, never the queue's.
function OwnTime({ zone, value, onChange }: { zone: string; value: string; onChange: (to: string) => void }) {
  const { t, i18n } = useLingui();
  const city = cityOf(zone, i18n.locale === "ar" ? "ar" : "en");
  return (
    <TextField
      label={t({ id: "composer.schedule.label", message: `Date and time (Time zone: ${city})` })}
      type="datetime-local"
      ltr
      testId="queue-date"
      value={value}
      onChange={onChange}
    />
  );
}

// What the panel still waits for before it can add, said beside the button; nothing once it is ready.
function useMissing(chosen: boolean, mode: Mode, slot: string | null, local: string): string | undefined {
  const { t } = useLingui();
  if (!chosen) return t({ id: "composer.queue.need_queue", message: "Choose a queue first." });
  if (mode === "date" && local === "")
    return t({ id: "composer.queue.need_time", message: "Pick a date and time first." });
  if (mode === "pick" && slot === null)
    return t({ id: "composer.queue.need_slot", message: "Choose a slot first." });
  return undefined;
}

function PanelButtons({
  missing,
  busy,
  onAdd,
  onClose,
}: {
  missing: string | undefined;
  busy: boolean;
  onAdd: () => Promise<unknown>;
  onClose: () => void;
}) {
  const ready = missing === undefined;
  return (
    <div className="flex flex-wrap justify-end gap-3">
      <Button onPress={onClose}>
        <Trans id="composer.queue.cancel">Cancel</Trans>
      </Button>
      <Button
        rank="primary"
        data-testid="queue-add-confirm"
        busy={busy}
        aria-disabled={!ready || busy}
        {...(ready ? { onPress: () => void onAdd() } : { reason: missing })}
      >
        <Trans id="composer.queue.confirm">Add to queue</Trans>
      </Button>
    </div>
  );
}

function SlotList({
  offered,
  queue,
  mode,
  slot,
  onSlot,
  workspace,
}: {
  offered: { slots: string[]; none: boolean };
  queue: Queue;
  mode: Mode;
  slot: string | null;
  onSlot: (slot: string) => void;
  workspace: string;
}) {
  const prefs = useFormatPrefs();
  const { i18n } = useLingui();
  const zone = cityOf(queue.tz, i18n.locale === "ar" ? "ar" : "en");
  if (offered.none) {
    return (
      <p data-testid="queue-no-slot-peek">
        <Trans id="composer.queue.no_slot">No free slot in the next 60 days.</Trans>{" "}
        <Link to={`/w/${workspace}/queues`} className="link-alone">
          <Trans id="composer.queue.add_slots">Add slots</Trans>
        </Link>
      </p>
    );
  }
  const first = offered.slots[0];
  if (mode === "next") {
    const when = first === undefined ? "" : formatDate(new Date(first), prefs, queue.tz, WHEN);
    return first === undefined ? null : (
      <p data-testid="queue-next-slot">
        <Trans id="composer.queue.next">
          Next free slot: <time dateTime={first}>{when}</time>, {zone}
        </Trans>
      </p>
    );
  }
  return (
    <Choices
      label={<Trans id="composer.queue.offered">Free slots ({zone})</Trans>}
      value={slot ?? ""}
      onChange={onSlot}
    >
      {offered.slots.map((one) => (
        <Choice key={one} value={one} testId="queue-slot-choice">
          <time dateTime={one}>{formatDate(new Date(one), prefs, queue.tz, WHEN)}</time>
        </Choice>
      ))}
    </Choices>
  );
}

// "Add to queue" and "Next free slot" of the schedule popover: the post takes the next free slot of a queue, a slot the
// person picks from the offered ones, or a time of their own that is not a slot.
export function QueueAdd({ props, ask }: { props: PublishProps; ask: Ask }) {
  const [open, setOpen] = useState(false);
  if (props.postId === undefined || props.selected.length === 0) return null;
  return (
    <>
      <div>
        <Button data-testid="queue-add" onPress={() => setOpen(true)}>
          <Trans id="composer.queue.open">Add to queue</Trans>
        </Button>
      </div>
      {open ? (
        <Dialog
          isOpen
          onOpenChange={(next) => !next && setOpen(false)}
          title={<Trans id="composer.queue.title">Add to queue</Trans>}
        >
          <Panel props={props} ask={ask} onClose={() => setOpen(false)} />
        </Dialog>
      ) : null}
    </>
  );
}
