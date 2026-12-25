import { Trans } from "@lingui/react/macro";
import type { ReactNode } from "react";
import { Link } from "react-router";
import { z } from "zod";
import { readZone } from "../account/prefs";
import { useLoad } from "../account/use-load";
import {
  HeldClientWords,
  HeldMediaWords,
  HeldQueueWords,
  HeldRestoreWords,
  TargetLabel,
  UnscheduledMark,
} from "../features/posts/post-words";
import { DirText } from "../ui/dir-text";
import { ErrorPanel } from "../ui/error-panel";
import { LoadingStatus } from "../ui/loading-status";
import { LocalizedDateTime } from "../ui/localized";
import { useCan } from "./shell-data";

const schema = z.object({
  items: z.array(
    z.object({
      post_id: z.uuid(),
      channel_id: z.uuid(),
      channel_name: z.string().nullable(),
      state: z.enum(["scheduled", "published", "failed", "missed"]),
      excerpt: z.string(),
      unscheduled_change: z.boolean().optional(),
      at: z.iso.datetime(),
      zone: z.string().nullable(),
      hold_reason: z.enum(["held_restore", "held_client", "held_media", "held_queue_paused"]).nullable(),
    }),
  ),
});
type Row = z.infer<typeof schema>["items"][number];

const LINK = "inline-flex min-h-6 pointer-coarse:min-h-11 items-center text-link underline";

// The time of a failed or missed post is the one it was planned for; when it failed is not known here. A held post
// keeps its time too, and will not go out at it.
function When({ row }: { row: Row }) {
  const at = new Date(row.at);
  const zone = row.zone ?? readZone();
  if (row.state === "scheduled" && row.hold_reason === null)
    return (
      <Trans id="posts.row.goes_out">
        Goes out <LocalizedDateTime value={at} timeZone={zone} />
      </Trans>
    );
  if (row.state === "published") return <LocalizedDateTime value={at} timeZone={zone} />;
  return (
    <Trans id="today.planned_for">
      Planned for <LocalizedDateTime value={at} timeZone={zone} />
    </Trans>
  );
}

const HOLD_WORDS = {
  held_restore: HeldRestoreWords,
  held_client: HeldClientWords,
  held_media: HeldMediaWords,
  held_queue_paused: HeldQueueWords,
};

function HoldLine(props: { ws: string; reason: keyof typeof HOLD_WORDS; channel: string }) {
  const resolves = useCan(props.ws, "publish.resolve");
  const Words = HOLD_WORDS[props.reason];
  return (
    <p className="text-sm">
      <Words channel={props.channel} resolves={resolves} />
    </p>
  );
}

function PostRow({ ws, row }: { ws: string; row: Row }) {
  return (
    <li
      data-testid="today-row"
      data-state={row.state}
      className="flex flex-col items-start gap-1 rounded-md border border-border px-5 py-4 wrap-anywhere"
    >
      <Link to={`/w/${ws}/posts/${row.post_id}`} className={LINK}>
        {row.excerpt ? <DirText>{row.excerpt}</DirText> : <Trans id="posts.row.no_text">No text yet</Trans>}
      </Link>
      {row.channel_name === null ? null : <DirText>{row.channel_name}</DirText>}
      <UnscheduledMark shown={row.unscheduled_change} />
      {row.state === "scheduled" ? null : (
        <span className="font-medium">
          <TargetLabel word={row.state} provider="" channel="" />
        </span>
      )}
      <span className="text-sm">
        <When row={row} />
      </span>
      {row.hold_reason === null ? null : (
        <HoldLine ws={ws} reason={row.hold_reason} channel={row.channel_name ?? ""} />
      )}
    </li>
  );
}

interface Copy {
  title: ReactNode;
  loading: ReactNode;
  failed: ReactNode;
  empty: ReactNode;
  action: { to: string; label: ReactNode };
}

function copyOf(ws: string, list: "next" | "recent", canCompose: boolean): Copy {
  if (list === "recent")
    return {
      title: <Trans id="today.recent.title">Last results</Trans>,
      loading: <Trans id="today.recent.loading">Loading the last results</Trans>,
      failed: <Trans id="today.recent.failed">We could not load the last results</Trans>,
      empty: <Trans id="today.recent.empty">No post has gone out yet.</Trans>,
      action: { to: `/w/${ws}/posts`, label: <Trans id="today.recent.action">See all posts</Trans> },
    };
  return {
    title: <Trans id="today.next.title">Next posts</Trans>,
    loading: <Trans id="today.next.loading">Loading the next posts</Trans>,
    failed: <Trans id="today.next.failed">We could not load the next posts</Trans>,
    empty: <Trans id="today.next.empty">No post is scheduled.</Trans>,
    action: canCompose
      ? { to: `/w/${ws}/posts/new`, label: <Trans id="today.next.write">Write a post</Trans> }
      : { to: `/w/${ws}/calendar`, label: <Trans id="today.next.calendar">Open the calendar</Trans> },
  };
}

/** The next posts to go out, or the last ones that ended. Each card reads and fails for itself. */
export function TodayCard(props: { ws: string; list: "next" | "recent"; canCompose: boolean }) {
  const { ws, list, canCompose } = props;
  const { state, reload } = useLoad(schema, `/api/v1/workspaces/${ws}/today/posts?list=${list}`);
  const copy = copyOf(ws, list, canCompose);
  return (
    <section data-testid={`today-${list}`} className="flex min-w-0 flex-col gap-3">
      <h2 className="font-heading text-lg">{copy.title}</h2>
      {state.status === "loading" ? <LoadingStatus shape="rows" label={copy.loading} retry={reload} /> : null}
      {state.status === "failed" ? (
        <ErrorPanel
          what={copy.failed}
          meaning={<Trans id="today.failed.meaning">Nothing was changed. Try again.</Trans>}
          error={state.error}
          onRetry={reload}
        />
      ) : null}
      {state.status === "done" && state.data.items.length === 0 ? (
        <div data-kind="first-use" className="flex flex-col items-start gap-1">
          <p>{copy.empty}</p>
          <Link to={copy.action.to} className={LINK}>
            {copy.action.label}
          </Link>
        </div>
      ) : null}
      {state.status === "done" && state.data.items.length > 0 ? (
        <ul className="flex flex-col gap-3">
          {state.data.items.map((row) => (
            <PostRow key={`${row.post_id}:${row.channel_id}:${row.at}`} ws={ws} row={row} />
          ))}
        </ul>
      ) : null}
    </section>
  );
}
