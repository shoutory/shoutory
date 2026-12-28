import { Trans, useLingui } from "@lingui/react/macro";
import { createContext, useContext, useEffect, useId, useRef } from "react";
import { Checkbox, CheckboxGroup } from "react-aria-components";
import { Link, useNavigate } from "react-router";
import { Box, BoxLocked } from "../../ui/box";
import { DirText } from "../../ui/dir-text";
import { EmptyState } from "../../ui/empty-state";
import { CapabilityChips, type Channel, RECONNECTABLE, useWords } from "../channels/channel-facts";
import type { Provider } from "./composer-data";

function PlugIcon() {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" className="size-4 fill-none stroke-current stroke-2">
      <path d="M9 3v5M15 3v5M6 8h12v4a6 6 0 0 1-12 0zM12 18v3" />
    </svg>
  );
}

function ChannelState({ channel, id }: { channel: Channel; id: string }) {
  const words = useWords();
  if (RECONNECTABLE.has(channel.connection_state)) {
    return (
      <span id={id} data-testid="picker-reconnect" className="flex items-center gap-2 text-sm text-attention">
        <PlugIcon />
        <Trans id="composer.picker.reconnect_needed">Reconnect needed</Trans>
      </span>
    );
  }
  const word =
    channel.connection_state === "connected"
      ? words.health.get(channel.health ?? "unknown")
      : words.state.get(channel.connection_state);
  return (
    <span id={id} data-testid="picker-state" className="flex items-center gap-2 text-sm text-text-muted">
      <span aria-hidden="true" className="size-2 rounded-full bg-current" />
      {word ?? words.unknownState}
    </span>
  );
}

// The id of the words that say why the channels are locked, for each box to be described by.
const LockedReason = createContext<string | null>(null);
const describedBy = (id: string | null) => (id === null ? {} : { "aria-describedby": id });

// The channels still to be sent, which cannot be unticked until they are unscheduled.
const StillToSend = createContext<ReadonlySet<string>>(new Set());

function ChannelRow({ channel, workspace }: { channel: Channel; workspace: string }) {
  const [nameId, stateId, scheduledId] = [useId(), useId(), useId()];
  const lockedId = useContext(LockedReason);
  const scheduled = useContext(StillToSend).has(channel.id);
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
      <Checkbox
        value={channel.id}
        data-testid="picker-channel"
        aria-labelledby={`${nameId} ${stateId}`}
        {...describedBy(lockedId ?? (scheduled ? scheduledId : null))}
        isReadOnly={scheduled}
        className="group flex min-h-6 pointer-coarse:min-h-11 items-center gap-3 outline-none"
      >
        <Box />
        <span className="flex flex-col">
          <span id={nameId}>
            <DirText>{channel.nickname ?? channel.display_name}</DirText>
          </span>
          {channel.handle ? (
            <span className="text-sm text-text-muted">
              <DirText dir="ltr">{channel.handle}</DirText>
            </span>
          ) : null}
        </span>
      </Checkbox>
      <ChannelState channel={channel} id={stateId} />
      {RECONNECTABLE.has(channel.connection_state) ? (
        <Link
          to={`/w/${workspace}/channels/${channel.id}`}
          className="min-h-6 pointer-coarse:leading-11 text-link underline"
        >
          <Trans id="composer.picker.reconnect">Reconnect</Trans>
        </Link>
      ) : null}
      {scheduled && lockedId === null ? (
        <p id={scheduledId} className="basis-full text-sm text-text-muted">
          <Trans id="composer.picker.scheduled">
            This channel is scheduled or waiting for approval. Unschedule it first, then remove it.
          </Trans>
        </p>
      ) : null}
    </div>
  );
}

function Group({
  channels,
  provider,
  workspace,
}: {
  channels: Channel[];
  provider: Provider | undefined;
  workspace: string;
}) {
  const words = useWords();
  const name = provider?.display_name ?? channels[0]?.provider_id ?? "";
  return (
    // biome-ignore lint/a11y/useSemanticElements: a group of boxes inside the one checkbox group
    <div role="group" aria-label={name} className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-3">
        <h3 className="text-md font-medium">
          <DirText>{name}</DirText>
          {provider?.lifecycle === "beta" ? (
            <span data-testid="picker-beta" className="ms-3 text-sm font-normal text-text-muted">
              <Trans id="composer.picker.beta">Beta</Trans>
            </span>
          ) : null}
        </h3>
        <CapabilityChips capabilities={provider?.capabilities ?? []} words={words} />
      </div>
      {channels.map((channel) => (
        <ChannelRow key={channel.id} channel={channel} workspace={workspace} />
      ))}
    </div>
  );
}

function groupsOf(channels: readonly Channel[]): Channel[][] {
  const groups = new Map<string, Channel[]>();
  for (const channel of channels)
    groups.set(channel.provider_id, [...(groups.get(channel.provider_id) ?? []), channel]);
  return [...groups.values()];
}

// React Aria does not pass `aria-disabled` on, so it is set on each box's own input. Keyed by text, so a new set with
// the same channels changes nothing.
function useLock(locked: boolean, channels: number, scheduled: ReadonlySet<string>) {
  const reasonId = useId();
  const section = useRef<HTMLElement>(null);
  const kept = [...scheduled].join();
  useEffect(() => {
    if (channels === 0) return;
    const ids = new Set(kept.split(","));
    const inputs = [...(section.current?.querySelectorAll<HTMLInputElement>('input[type="checkbox"]') ?? [])];
    const boxes = inputs.filter((box) => locked || ids.has(box.value));
    for (const box of boxes) box.setAttribute("aria-disabled", "true");
    return () => {
      for (const box of boxes) box.removeAttribute("aria-disabled");
    };
  }, [locked, channels, kept]);
  return { reasonId: locked ? reasonId : null, section };
}

function Heading({ lockedId }: { lockedId: string | null }) {
  return (
    <>
      <h2 id="composer-channels" className="font-heading text-xl">
        <Trans id="composer.picker.title">Channels</Trans>
      </h2>
      {lockedId === null ? null : (
        <p id={lockedId} data-testid="picker-locked" className="text-sm text-text-muted">
          <Trans id="composer.picker.locked">
            The channels cannot be changed, because this post is already live.
          </Trans>
        </p>
      )}
    </>
  );
}

export function ChannelPicker({
  workspace,
  channels,
  providers,
  selected,
  onChange,
  readOnly,
  locked,
  scheduled,
}: {
  workspace: string;
  channels: readonly Channel[];
  providers: ReadonlyMap<string, Provider>;
  selected: readonly string[];
  onChange: (ids: string[]) => void;
  readOnly: boolean;
  /** Set for a post that is live: its channels are the ones it went to. */
  locked: boolean;
  /** The channels still to be sent, which stay chosen. */
  scheduled: ReadonlySet<string>;
}) {
  const { t } = useLingui();
  const { reasonId, section } = useLock(locked, channels.length, scheduled);
  const kept = selected.filter((id) => scheduled.has(id));
  const held = readOnly || locked;
  const navigate = useNavigate();
  if (channels.length === 0) {
    return (
      <EmptyState
        kind="first-use"
        title={<Trans id="composer.picker.empty.title">No channels yet</Trans>}
        action={{
          label: t({ id: "composer.picker.empty.action", message: "Connect a channel" }),
          onPress: () => void navigate(`/w/${workspace}/channels`),
          testId: "picker-connect",
        }}
      >
        <Trans id="composer.picker.empty.body">Connect a channel to choose where this post goes.</Trans>
      </EmptyState>
    );
  }
  const all = channels.map((channel) => channel.id);
  const everything = all.every((id) => selected.includes(id));
  return (
    <BoxLocked value={reasonId !== null}>
      <section ref={section} aria-labelledby="composer-channels" className="flex flex-col gap-3">
        <Heading lockedId={reasonId} />
        <Checkbox
          {...describedBy(reasonId)}
          data-testid="picker-all"
          isSelected={everything}
          isIndeterminate={!everything && selected.length > 0}
          isReadOnly={held}
          onChange={(on) => onChange(on ? all : kept)}
          className="group flex min-h-6 pointer-coarse:min-h-11 items-center gap-3 outline-none"
        >
          <Box />
          <Trans id="composer.picker.all">Select all</Trans>
        </Checkbox>
        <CheckboxGroup
          aria-labelledby="composer-channels"
          value={[...selected]}
          onChange={onChange}
          isReadOnly={held}
          className="flex flex-col gap-3"
        >
          <LockedReason value={reasonId}>
            <StillToSend value={scheduled}>
              {groupsOf(channels).map((group) => (
                <Group
                  key={group[0]?.provider_id}
                  channels={group}
                  provider={providers.get(group[0]?.provider_id ?? "")}
                  workspace={workspace}
                />
              ))}
            </StillToSend>
          </LockedReason>
        </CheckboxGroup>
      </section>
    </BoxLocked>
  );
}
