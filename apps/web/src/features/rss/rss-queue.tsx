import { Trans, useLingui } from "@lingui/react/macro";
import { type FormEvent, useState } from "react";
import { Checkbox } from "react-aria-components";
import { z } from "zod";
import type { useLoad } from "../../account/use-load";
import { ApiError, keyedPost } from "../../http/client";
import { formatNumber } from "../../i18n/i18n";
import { useOnline } from "../../shell/offline-banner";
import { Box } from "../../ui/box";
import { Button } from "../../ui/button";
import { Dialog } from "../../ui/dialog";
import { ErrorPanel } from "../../ui/error-panel";
import { LoadingStatus } from "../../ui/loading-status";
import { useFormatPrefs } from "../../ui/localized";
import { Select } from "../../ui/select";
import { TextField } from "../../ui/text-field";
import { type Queue, queueSchema } from "../queues/queue-data";
import { capOf, DRAFTS, type Feed, feedSchema, MAX_CAP, type QueueValue, queueBody } from "./rss-data";

// Where a feed's new items go: drafts, or a queue up to a cap a day.
export const queueList = z.array(queueSchema);
export type Queues = ReturnType<typeof useLoad<Queue[]>>;

export function useQueueRefusal(): [string, string] {
  const { t } = useLingui();
  return [
    t({ id: "rss.refused.queue", message: "This queue does not post to every chosen channel" }),
    t({
      id: "rss.refused.queue.meaning",
      message: "Nothing was saved. Add the channels to the queue, or choose another queue.",
    }),
  ];
}

export function SignatureBox({ selected, onChange }: { selected: boolean; onChange: (on: boolean) => void }) {
  return (
    <Checkbox
      data-testid="rss-signature"
      isSelected={selected}
      onChange={onChange}
      className="group flex min-h-6 pointer-coarse:min-h-11 items-center gap-2 outline-none"
    >
      <Box />
      <Trans id="rss.add.signature">Add each channel's signature and UTM to its posts</Trans>
    </Checkbox>
  );
}

export function QueueFields({
  queues,
  value,
  policy,
  onChange,
}: {
  queues: Queues;
  value: QueueValue;
  policy: boolean;
  onChange: (value: QueueValue) => void;
}) {
  const { t } = useLingui();
  const named = queues.state.status === "done" ? queues.state.data : [];
  const options = [
    { value: DRAFTS, label: t({ id: "rss.queue.drafts", message: "Keep new items as drafts" }) },
    ...named.map((queue) => ({ value: queue.id, label: queue.name })),
  ];
  return (
    <div className="flex flex-col gap-3">
      <Select
        label={t({ id: "rss.queue.label", message: "New items" })}
        testId="rss-queue-choice"
        value={value.queue}
        options={options}
        onChange={(queue) => onChange({ ...value, queue })}
      />
      {queues.state.status === "loading" ? (
        <LoadingStatus
          shape="rows"
          label={<Trans id="rss.queue.loading">Loading your queues</Trans>}
          retry={queues.reload}
        />
      ) : null}
      {queues.state.status === "failed" ? (
        <ErrorPanel
          error={queues.state.error}
          what={<Trans id="rss.queue.load_failed">We could not load your queues</Trans>}
          meaning={<Trans id="rss.queue.load_failed.meaning">Nothing was changed. Try again.</Trans>}
          onRetry={queues.reload}
        />
      ) : null}
      {value.queue === DRAFTS ? null : (
        <CapFields value={value} policy={policy} onChange={(cap) => onChange({ ...value, cap })} />
      )}
    </div>
  );
}

function CapFields({
  value,
  policy,
  onChange,
}: {
  value: QueueValue;
  policy: boolean;
  onChange: (cap: string) => void;
}) {
  const { t } = useLingui();
  return (
    <>
      <TextField
        label={t({ id: "rss.queue.cap", message: "Most posts to queue in a day (1 to 50)" })}
        testId="rss-queue-cap"
        ltr
        inputMode="numeric"
        value={value.cap}
        onChange={onChange}
        {...(capOf(value.cap) === null
          ? {
              errorMessage: t({
                id: "rss.queue.cap.invalid",
                message: `Use a whole number from 1 to ${MAX_CAP}.`,
              }),
            }
          : {})}
      />
      {policy ? (
        <p className="text-sm text-text-muted" data-testid="rss-approval-note">
          <Trans id="rss.queue.approval">
            Queued items wait for someone to approve them, other than the person who added the feed.
          </Trans>{" "}
          <Trans id="rss.queue.approval_none">If nobody else can approve, new items stay drafts.</Trans>
        </p>
      ) : null}
    </>
  );
}

/** The feed's destination in words, on its row. */
export function Destination({ feed, queues }: { feed: Feed; queues: Queues }) {
  const prefs = useFormatPrefs();
  if (feed.queue_id === null) return <Trans id="rss.destination.drafts">Kept as drafts</Trans>;
  const name =
    queues.state.status === "done"
      ? queues.state.data.find((one) => one.id === feed.queue_id)?.name
      : undefined;
  const cap = formatNumber(feed.daily_cap, prefs);
  if (name === undefined) return <Trans id="rss.destination.unnamed">In a queue, up to {cap} a day</Trans>;
  return (
    <Trans id="rss.destination.queue">
      <bdi>{name}</bdi>, up to {cap} a day
    </Trans>
  );
}

function useQueueSave(workspace: string, feed: Feed, onSaved: (feed: Feed) => void) {
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<ApiError | null>(null);
  const [post] = useState(keyedPost);
  const save = async (value: QueueValue, signed: boolean) => {
    setBusy(true);
    setRefused(null);
    const path = `/api/v1/workspaces/${workspace}/rss-feeds/${feed.id}`;
    const body = {
      expected_version: feed.version,
      ...queueBody(value),
      ...(signed === feed.add_signature ? {} : { add_signature: signed }),
    };
    try {
      onSaved(await post(feedSchema, path, body, { method: "PATCH" }));
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      setRefused(error);
      setBusy(false);
    }
  };
  return { busy, refused, save };
}

function Refused({ error }: { error: ApiError }) {
  const queue = useQueueRefusal();
  const known = error.details?.reason === "channel_not_in_queue";
  return (
    <ErrorPanel
      focusOnMount
      error={error}
      what={known ? queue[0] : <Trans id="rss.change.failed">We could not change this feed</Trans>}
      meaning={
        known ? queue[1] : <Trans id="rss.change.failed.meaning">Nothing was changed. Try again.</Trans>
      }
    />
  );
}

export function QueueDialog({
  workspace,
  feed,
  queues,
  policy,
  onClose,
  onSaved,
}: {
  workspace: string;
  feed: Feed;
  queues: Queues;
  policy: boolean;
  onClose: () => void;
  onSaved: (feed: Feed) => void;
}) {
  const [value, setValue] = useState<QueueValue>({
    queue: feed.queue_id ?? DRAFTS,
    cap: String(feed.daily_cap),
  });
  const [signed, setSigned] = useState(feed.add_signature);
  const change = useQueueSave(workspace, feed, onSaved);
  const invalid = value.queue !== DRAFTS && capOf(value.cap) === null;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!change.busy && !invalid) void change.save(value, signed);
  };
  return (
    <Dialog
      isOpen
      locked={change.busy}
      onOpenChange={(open) => !open && onClose()}
      title={<Trans id="rss.queue.title">Feed settings</Trans>}
    >
      <form onSubmit={submit} className="flex flex-col gap-4" data-testid="rss-queue-form">
        <SignatureBox selected={signed} onChange={setSigned} />
        <QueueFields queues={queues} value={value} policy={policy} onChange={setValue} />
        {change.refused === null ? null : <Refused error={change.refused} />}
        <SaveRow busy={change.busy} blocked={invalid} onClose={onClose} />
      </form>
    </Dialog>
  );
}

function SaveRow({ busy, blocked, onClose }: { busy: boolean; blocked: boolean; onClose: () => void }) {
  const { t } = useLingui();
  const online = useOnline();
  return (
    <div className="flex flex-wrap justify-end gap-3">
      <Button onPress={onClose}>
        <Trans id="rss.confirm.cancel">Cancel</Trans>
      </Button>
      <Button
        type="submit"
        data-testid="rss-queue-save"
        busy={busy}
        aria-disabled={!online || busy || blocked}
        {...(online
          ? {}
          : { reason: t({ id: "auth.offline", message: "You are offline. This needs the server." }) })}
      >
        <Trans id="rss.queue.save">Save</Trans>
      </Button>
    </div>
  );
}
