import { Trans, useLingui } from "@lingui/react/macro";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { Checkbox } from "react-aria-components";
import { Link } from "react-router";
import { useLoad } from "../../account/use-load";
import { ApiError, keyedPost, requestPages } from "../../http/client";
import { useOnline } from "../../shell/offline-banner";
import { Box } from "../../ui/box";
import { Button } from "../../ui/button";
import { Dialog } from "../../ui/dialog";
import { DirText } from "../../ui/dir-text";
import { ErrorPanel } from "../../ui/error-panel";
import { LoadingStatus } from "../../ui/loading-status";
import { TextField } from "../../ui/text-field";
import {
  addressOf,
  capOf,
  channelRows,
  DRAFTS,
  type Feed,
  feedSchema,
  intervalOf,
  MAX_INTERVAL,
  MIN_INTERVAL,
  type QueueValue,
  queueBody,
} from "./rss-data";
import { QueueFields, type Queues, SignatureBox, useQueueRefusal } from "./rss-queue";

// Why a save was refused, in the words of its reason: what happened and what to do. The server names no host.
type Words = Record<string, [string, string]>;

function useAddressWords(): Words {
  const { t } = useLingui();
  return {
    address_not_allowed: [
      t({ id: "rss.refused.address", message: "This address is not allowed" }),
      t({
        id: "rss.refused.address.meaning",
        message:
          "Feeds can only be read from public https addresses. Nothing was saved. Check the address and try again.",
      }),
    ],
    http_not_allowed: [
      t({ id: "rss.refused.http", message: "This address does not use https" }),
      t({
        id: "rss.refused.http.meaning",
        message: "Only secure addresses are read. Nothing was saved. Use the https address of the feed.",
      }),
    ],
  };
}

function useReadWords(): Words {
  const { t } = useLingui();
  return {
    not_a_feed: [
      t({ id: "rss.refused.not_a_feed", message: "This address is not a feed" }),
      t({
        id: "rss.refused.not_a_feed.meaning",
        message:
          "It answered, but not with an RSS or Atom feed. Nothing was saved. Open the page's feed link and use that address.",
      }),
    ],
    encoded_reply: [
      t({ id: "rss.refused.encoded", message: "The site sent the feed in a form we do not read" }),
      t({
        id: "rss.refused.encoded.meaning",
        message:
          "It compressed the answer although we asked for plain text. Nothing was saved. Try another address.",
      }),
    ],
    too_large: [
      t({ id: "rss.refused.too_large", message: "The feed is too large" }),
      t({
        id: "rss.refused.too_large.meaning",
        message: "Feeds over 2 MiB are not read. Nothing was saved. Use a smaller feed.",
      }),
    ],
    error_status: [
      t({ id: "rss.refused.error_status", message: "The site answered with an error" }),
      t({
        id: "rss.refused.error_status.meaning",
        message: "It did not give the feed. Nothing was saved. Try again later.",
      }),
    ],
  };
}

function useCaseWords(): Words {
  const { t } = useLingui();
  return {
    duplicate_address: [
      t({ id: "rss.refused.duplicate", message: "This feed is already added" }),
      t({
        id: "rss.refused.duplicate.meaning",
        message: "Another member added this address. Nothing was changed. Ask them or pick another feed.",
      }),
    ],
    feed_cap: [
      t({ id: "rss.refused.cap", message: "This workspace has 20 feeds" }),
      t({
        id: "rss.refused.cap.meaning",
        message: "That is the most it can hold. Nothing was saved. Delete a feed you no longer use first.",
      }),
    ],
  };
}

function Refusal({ error }: { error: ApiError }) {
  const { t } = useLingui();
  const words: Words = {
    ...useAddressWords(),
    ...useReadWords(),
    ...useCaseWords(),
    channel_not_in_queue: useQueueRefusal(),
  };
  const [what, meaning] = words[error.details?.reason ?? ""] ?? [
    t({ id: "rss.refused.failed", message: "We could not read this feed" }),
    t({
      id: "rss.refused.failed.meaning",
      message: "The site did not answer in time or the network failed. Nothing was saved. Try again.",
    }),
  ];
  return <ErrorPanel focusOnMount error={error} what={what} meaning={meaning} />;
}

function ChannelBoxes({
  workspace,
  chosen,
  onChange,
}: {
  workspace: string;
  chosen: string[];
  onChange: (ids: string[]) => void;
}) {
  const channels = useLoad(channelRows, `/api/v1/workspaces/${workspace}/channels`, 0, requestPages);
  if (channels.state.status === "loading") {
    return (
      <LoadingStatus
        shape="form"
        label={<Trans id="rss.add.channels_loading">Loading channels</Trans>}
        retry={channels.reload}
      />
    );
  }
  if (channels.state.status === "failed") {
    return (
      <ErrorPanel
        error={channels.state.error}
        what={<Trans id="rss.add.channels_failed">We could not load your channels</Trans>}
        meaning={<Trans id="rss.add.channels_failed.meaning">Nothing was changed. Try again.</Trans>}
        onRetry={channels.reload}
      />
    );
  }
  if (channels.state.data.length === 0) {
    return (
      <p data-testid="rss-no-channels">
        <Trans id="rss.add.no_channels">A feed posts to channels, and this workspace has none.</Trans>{" "}
        <Link to={`/w/${workspace}/channels`} className="text-link underline">
          <Trans id="rss.add.connect">Connect a channel</Trans>
        </Link>
      </p>
    );
  }
  return (
    <fieldset className="flex flex-col gap-2" data-testid="rss-channels">
      <legend className="text-sm font-medium">
        <Trans id="rss.add.channels">Post to</Trans>
      </legend>
      {channels.state.data.map((channel) => (
        <Checkbox
          key={channel.id}
          data-testid="rss-channel"
          isSelected={chosen.includes(channel.id)}
          onChange={(on) => onChange(on ? [...chosen, channel.id] : chosen.filter((id) => id !== channel.id))}
          className="group flex min-h-6 pointer-coarse:min-h-11 items-center gap-2 outline-none"
        >
          <Box />
          <DirText>{channel.nickname ?? channel.display_name}</DirText>
        </Checkbox>
      ))}
    </fieldset>
  );
}

function IntervalField({
  value,
  valid,
  onChange,
}: {
  value: string;
  valid: boolean;
  onChange: (value: string) => void;
}) {
  const { t } = useLingui();
  return (
    <TextField
      label={t({ id: "rss.add.interval", message: "Check every (minutes, 15 to 1440)" })}
      testId="rss-interval"
      placeholder={t({ id: "rss.ph.interval", message: "60" })}
      ltr
      inputMode="numeric"
      value={value}
      onChange={onChange}
      {...(valid
        ? {}
        : {
            errorMessage: t({
              id: "rss.add.interval.invalid",
              message: `Use a whole number from ${MIN_INTERVAL} to ${MAX_INTERVAL}.`,
            }),
          })}
    />
  );
}

function SubmitRow({ busy, blocked, onClose }: { busy: boolean; blocked: boolean; onClose: () => void }) {
  const { t } = useLingui();
  const online = useOnline();
  return (
    <div className="flex flex-wrap justify-end gap-3">
      <Button data-testid="rss-add-cancel" onPress={onClose}>
        <Trans id="rss.add.cancel">Cancel</Trans>
      </Button>
      <Button
        type="submit"
        data-testid="rss-add-submit"
        busy={busy}
        aria-disabled={!online || busy || blocked}
        {...(online
          ? {}
          : { reason: t({ id: "auth.offline", message: "You are offline. This needs the server." }) })}
      >
        {busy ? (
          <Trans id="rss.add.checking">Reading the feed</Trans>
        ) : (
          <Trans id="rss.add.submit">Add feed</Trans>
        )}
      </Button>
    </div>
  );
}

function useAdd(workspace: string, onSaved: (feed: Feed) => void) {
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<ApiError | null>(null);
  const [post] = useState(keyedPost);
  const running = useRef<AbortController | null>(null);
  // Closing the dialog ends the save's request, so the server stops reading a feed nobody waits for.
  useEffect(() => () => running.current?.abort(), []);
  const save = async (body: Record<string, unknown>) => {
    setBusy(true);
    setRefused(null);
    const call = new AbortController();
    running.current = call;
    try {
      const path = `/api/v1/workspaces/${workspace}/rss-feeds`;
      onSaved(await post(feedSchema, path, body, { signal: call.signal }));
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      if (call.signal.aborted) return;
      setRefused(error);
      setBusy(false);
    }
  };
  return { busy, refused, save };
}

export function AddFeed({
  workspace,
  queues,
  policy,
  onClose,
  onSaved,
}: {
  workspace: string;
  queues: Queues;
  policy: boolean;
  onClose: () => void;
  onSaved: (feed: Feed) => void;
}) {
  const { t } = useLingui();
  const [url, setUrl] = useState("");
  const [interval, setInterval] = useState("60");
  const [chosen, setChosen] = useState<string[]>([]);
  const [signed, setSigned] = useState(false);
  const [queue, setQueue] = useState<QueueValue>({ queue: DRAFTS, cap: "10" });
  const { busy, refused, save } = useAdd(workspace, onSaved);
  const minutes = intervalOf(interval);
  const badCap = queue.queue !== DRAFTS && capOf(queue.cap) === null;
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || addressOf(url) === "" || minutes === null || chosen.length === 0 || badCap) return;
    await save({
      url: addressOf(url),
      interval_minutes: minutes,
      channel_ids: chosen,
      ...(queue.queue === DRAFTS ? {} : queueBody(queue)),
      ...(signed ? { add_signature: true } : {}),
    });
  };
  return (
    <Dialog
      isOpen
      locked={busy}
      onOpenChange={(open) => !open && onClose()}
      title={<Trans id="rss.add.title">Add a feed</Trans>}
    >
      <form
        onSubmit={(event) => void submit(event)}
        className="flex flex-col gap-4"
        data-testid="rss-add-form"
      >
        <TextField
          label={t({ id: "rss.add.url", message: "Feed address" })}
          testId="rss-url"
          placeholder={t({ id: "rss.ph.url", message: "https://example.com/feed.xml" })}
          ltr
          value={url}
          onChange={setUrl}
          isRequired
        />
        <IntervalField value={interval} onChange={setInterval} valid={minutes !== null} />
        <ChannelBoxes workspace={workspace} chosen={chosen} onChange={setChosen} />
        <SignatureBox selected={signed} onChange={setSigned} />
        <QueueFields queues={queues} value={queue} policy={policy} onChange={setQueue} />
        <p className="text-sm text-text-muted">
          <Trans id="rss.add.baseline">Items already in the feed are not posted.</Trans>
        </p>
        {refused === null ? null : <Refusal error={refused} />}
        <SubmitRow busy={busy} blocked={chosen.length === 0 || badCap} onClose={onClose} />
      </form>
    </Dialog>
  );
}
