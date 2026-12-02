import { Trans, useLingui } from "@lingui/react/macro";
import { useEffect, useState } from "react";
import { z } from "zod";
import { ApiError, request } from "../../../http/client";
import { Button } from "../../../ui/button";
import { DirText } from "../../../ui/dir-text";
import { ErrorPanel } from "../../../ui/error-panel";
import { Select } from "../../../ui/select";
import { TextField } from "../../../ui/text-field";
import { helperBase, type MentionRow, mentionRow, mentionToken } from "./helpers-data";

export interface LookupChannel {
  id: string;
  name: string;
}

type Found =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "done"; rows: MentionRow[] }
  | { kind: "failed"; error: ApiError };

const DEBOUNCE_MS = 300;
const MIN_QUERY = 2;
const list = z.array(mentionRow);

// One request in flight: a new query or channel ends the one before it. A failure is shown as a failure, never as an
// empty list that would read as "no one found".
function useLookup(workspace: string, channel: string, query: string): Found {
  const [found, setFound] = useState<Found>({ kind: "idle" });
  useEffect(() => {
    const typed = query.trim();
    if (typed.length < MIN_QUERY || channel === "") {
      setFound({ kind: "idle" });
      return;
    }
    const controller = new AbortController();
    setFound({ kind: "loading" });
    const timer = setTimeout(() => {
      const path = `${helperBase(workspace)}/channels/${channel}/mentions?q=${encodeURIComponent(typed)}`;
      request(list, path, { signal: controller.signal }).then(
        (rows) => setFound({ kind: "done", rows }),
        (error: unknown) => {
          if (controller.signal.aborted) return;
          if (!(error instanceof ApiError)) throw error;
          setFound({ kind: "failed", error });
        },
      );
    }, DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [workspace, channel, query]);
  return found;
}

// The account's picture is never loaded from the provider: the first letter of the name stands in for it.
function Initial({ name }: { name: string }) {
  return (
    <span
      aria-hidden="true"
      className="flex size-8 shrink-0 items-center justify-center rounded-full bg-highlight text-sm font-medium"
    >
      {[...name.trim()][0] ?? "?"}
    </span>
  );
}

// What the refusal means for the person: too many lookups, a channel that is not connected, or any other failure.
function FailedMeaning({ error }: { error: ApiError }) {
  if (error.code === "too_many_requests") {
    return (
      <Trans id="composer.helpers.mention.failed.limited">
        Too many lookups on this channel just now. Nothing was inserted. Wait a little, then try again.
      </Trans>
    );
  }
  if (error.details?.reason === "channel_not_connected") {
    return (
      <Trans id="composer.helpers.mention.failed.disconnected">
        This channel is not connected. Nothing was inserted. Reconnect it, then try again.
      </Trans>
    );
  }
  return (
    <Trans id="composer.helpers.mention.failed.meaning">
      The provider did not answer. Nothing was inserted. Try again in a moment.
    </Trans>
  );
}

function Results({ found, onPick }: { found: Found; onPick: (row: MentionRow) => void }) {
  const { t } = useLingui();
  if (found.kind === "failed") {
    return (
      <ErrorPanel
        error={found.error}
        what={<Trans id="composer.helpers.mention.failed.what">We could not look people up</Trans>}
        meaning={<FailedMeaning error={found.error} />}
      />
    );
  }
  if (found.kind === "done" && found.rows.length === 0) {
    return (
      <p data-testid="mention-none">
        <Trans id="composer.helpers.mention.none">No one matches that.</Trans>
      </p>
    );
  }
  if (found.kind !== "done") return null;
  return (
    <ul
      aria-label={t({ id: "composer.helpers.mention.results", message: "People found" })}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: the labelled region must be reachable to scroll it
      tabIndex={0}
      className="flex max-h-60 flex-col gap-2 overflow-auto"
      data-testid="mention-results"
    >
      {found.rows.map((row) => (
        <li key={row.provider_user_id} className="flex items-center gap-3" data-testid="mention-row">
          <Initial name={row.display_name || row.handle} />
          <span className="flex min-w-0 flex-1 flex-col">
            <DirText>{row.display_name || row.handle}</DirText>
            <span className="text-sm text-text-muted">
              <DirText dir="ltr">{row.handle}</DirText>
            </span>
          </span>
          <Button data-testid="mention-insert" onPress={() => onPick(row)}>
            <Trans id="composer.helpers.insert">Insert</Trans>
          </Button>
        </li>
      ))}
    </ul>
  );
}

/** Looks a person up on one channel and inserts the mention as the neutral token the version is written from. */
export function MentionPanel({
  workspace,
  channels,
  onInsert,
}: {
  workspace: string;
  channels: readonly LookupChannel[];
  onInsert: (token: string) => void;
}) {
  const { t } = useLingui();
  const [channel, setChannel] = useState(channels[0]?.id ?? "");
  const [query, setQuery] = useState("");
  const found = useLookup(workspace, channel, query);
  if (channels.length === 0) {
    return (
      <p data-testid="mention-unavailable">
        <Trans id="composer.helpers.mention.unavailable">
          None of the channels of this post can look people up. Pick a channel that can, then try again.
        </Trans>
      </p>
    );
  }
  return (
    <div className="flex flex-col gap-3">
      {channels.length > 1 ? (
        <Select
          label={t({ id: "composer.helpers.mention.channel", message: "Look up on" })}
          testId="mention-channel"
          value={channel}
          onChange={setChannel}
          options={channels.map((one) => ({ value: one.id, label: one.name }))}
        />
      ) : null}
      <TextField
        label={t({ id: "composer.helpers.mention.search", message: "Search by name" })}
        testId="mention-query"
        value={query}
        onChange={setQuery}
      />
      <p role="status" className="text-sm text-text-muted">
        {found.kind === "loading" ? <Trans id="composer.helpers.mention.loading">Searching</Trans> : null}
      </p>
      <Results found={found} onPick={(row) => onInsert(mentionToken(row.handle))} />
    </div>
  );
}
