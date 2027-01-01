import { Trans, useLingui } from "@lingui/react/macro";
import { bulkAnswer } from "@shoutory/core/approval/view-model";
import { useState } from "react";
import { Checkbox } from "react-aria-components";
import { Link } from "react-router";
import { request } from "../../http/client";
import { formatNumber } from "../../i18n/i18n";
import { Banner } from "../../ui/banner";
import { Box } from "../../ui/box";
import { Button } from "../../ui/button";
import { nameList } from "../../ui/dir-text";
import { EmptyState } from "../../ui/empty-state";
import { LoadingStatus } from "../../ui/loading-status";
import { useFormatPrefs } from "../../ui/localized";
import { MediaStill } from "../../ui/media-still";
import { type ListItem, readList, thumbPath, useDates, usePortalLoad, videoPath } from "./portal-data";
import { IdentityDialog } from "./portal-decide";
import { PortalFailure } from "./portal-shell";

// What waits for the client, grouped by day, and what this link has decided.

function KindLabel({ kind }: { kind: ListItem["kind"] }) {
  if (kind === "edit") return <Trans id="portal.kind.edit">Change to a published post</Trans>;
  if (kind === "delete") return <Trans id="portal.kind.delete">Removal of a published post</Trans>;
  return <Trans id="portal.kind.publish">New post</Trans>;
}

function Card({
  item,
  selected,
  onSelect,
  dated = false,
}: {
  item: ListItem;
  selected: boolean | null;
  onSelect: (on: boolean) => void;
  /** A card under no day heading names its date itself. */
  dated?: boolean;
}) {
  const { time, both } = useDates();
  const { t } = useLingui();
  return (
    <li
      data-testid="portal-card"
      className="flex items-start gap-3 rounded-md border border-border bg-surface p-4"
    >
      {selected === null ? null : (
        <Checkbox
          isSelected={selected}
          onChange={onSelect}
          aria-label={t({ id: "portal.card.select", message: "Select this post" })}
          className="group mt-1 flex min-h-6 pointer-coarse:min-h-11 min-w-6 outline-none"
        >
          <Box />
        </Checkbox>
      )}
      {item.thumb_media_id === null ? null : (
        <MediaStill
          list
          thumb={thumbPath(item.thumb_media_id)}
          video={videoPath(item.thumb_media_id)}
          alt=""
          width={64}
          height={64}
          className="size-16 shrink-0 rounded-md object-cover"
        />
      )}
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <Link to={`/portal/r/${item.request_id}`} className="line-clamp-2 text-link underline" dir="auto">
          {item.preview === "" ? <Trans id="portal.card.no_text">A post without text</Trans> : item.preview}
        </Link>
        <span className="text-sm text-text-muted">
          <KindLabel kind={item.kind} />
          {item.due_at === null ? null : <> · {(dated ? both : time)(item.due_at)}</>}
        </span>
        <span className="text-sm text-text-muted">{nameList(item.channels)}</span>
        {item.held ? (
          <span className="self-start rounded-md border border-border-control px-2 text-sm font-medium">
            <Trans id="portal.send.on_hold">On hold</Trans>
          </span>
        ) : null}
      </div>
    </li>
  );
}

function groupByDay(items: readonly ListItem[], day: (iso: string) => string) {
  const dated = items.filter((item) => item.due_at !== null);
  dated.sort((a, b) => String(a.due_at).localeCompare(String(b.due_at)));
  const groups = new Map<string, ListItem[]>();
  for (const item of dated) {
    const key = day(String(item.due_at));
    groups.set(key, [...(groups.get(key) ?? []), item]);
  }
  const undated = items.filter((item) => item.due_at === null);
  return { groups: [...groups], undated };
}

function BulkResult({ results }: { results: { outcome: string; reason?: string | undefined }[] }) {
  const approved = results.filter((one) => one.outcome === "approved").length;
  const left = results.length - approved;
  return (
    <Banner tone={left === 0 ? "info" : "attention"}>
      <Trans id="portal.bulk.result">
        {approved} approved. {left} not changed: open each one to see why.
      </Trans>
    </Banner>
  );
}

function Waiting({ items, reload }: { items: ListItem[]; reload: () => void }) {
  const { day } = useDates();
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [asking, setAsking] = useState(false);
  const [results, setResults] = useState<{ outcome: string; reason?: string | undefined }[] | null>(null);
  const { groups, undated } = groupByDay(items, day);
  const prefs = useFormatPrefs();
  const count = formatNumber(picked.size, prefs);
  const flip = (id: string, on: boolean) =>
    setPicked((now) => new Set(on ? [...now, id] : [...now].filter((one) => one !== id)));
  const approve = async (who: { name: string; email: string }) => {
    const answer = await request(bulkAnswer, "/api/portal/review/bulk-approve", {
      method: "POST",
      body: { request_ids: [...picked], ...who },
    });
    setResults(answer.results);
    setPicked(new Set());
    reload();
  };
  const row = (item: ListItem) => (
    <Card
      key={item.request_id}
      item={item}
      selected={item.kind === "publish" && item.open_comments === 0 ? picked.has(item.request_id) : null}
      onSelect={(on) => flip(item.request_id, on)}
    />
  );
  return (
    <>
      {results === null ? null : <BulkResult results={results} />}
      {items.length === 0 ? (
        <EmptyState kind="cleared" title={<Trans id="portal.empty.title">Nothing to review right now</Trans>}>
          <Trans id="portal.empty.body">When something is ready for your OK, it will appear here.</Trans>
        </EmptyState>
      ) : (
        <>
          {picked.size === 0 ? null : (
            <div className="flex items-center gap-3">
              <Button rank="primary" data-testid="approve-selected" onPress={() => setAsking(true)}>
                <Trans id="portal.bulk.approve">Approve selected ({count})</Trans>
              </Button>
            </div>
          )}
          {groups.map(([label, list]) => (
            <section key={label} className="flex flex-col gap-3">
              <h2 className="font-heading text-lg">
                {label} <span className="text-text-muted">({formatNumber(list.length, prefs)})</span>
              </h2>
              <ul className="flex flex-col gap-3">{list.map(row)}</ul>
            </section>
          ))}
          {undated.length === 0 ? null : (
            <section className="flex flex-col gap-3">
              <h2 className="font-heading text-lg">
                <Trans id="portal.group.undated">No date yet</Trans>{" "}
                <span className="text-text-muted">({formatNumber(undated.length, prefs)})</span>
              </h2>
              <ul className="flex flex-col gap-3">{undated.map(row)}</ul>
            </section>
          )}
        </>
      )}
      <IdentityDialog
        open={asking}
        title={<Trans id="portal.bulk.title">Approve the selected posts</Trans>}
        confirm={<Trans id="portal.bulk.confirm">Approve</Trans>}
        onClose={() => setAsking(false)}
        onConfirm={approve}
      />
    </>
  );
}

function DecisionWord({ decision }: { decision: ListItem["decision"] }) {
  return decision === "approve" ? (
    <Trans id="portal.decision.approved">Approved</Trans>
  ) : (
    <Trans id="portal.decision.changes">Changes requested</Trans>
  );
}

function Decided({ items }: { items: ListItem[] }) {
  const { both } = useDates();
  if (items.length === 0) {
    return (
      <EmptyState
        kind="cleared"
        title={<Trans id="portal.history.empty">You have not decided anything yet</Trans>}
      >
        <Trans id="portal.history.empty_body">Your decisions on this link will be listed here.</Trans>
      </EmptyState>
    );
  }
  return (
    <table className="w-full text-start" data-testid="portal-history">
      <thead>
        <tr>
          <th className="py-2 pe-5 text-start">
            <Trans id="portal.history.post">Post</Trans>
          </th>
          <th className="py-2 pe-5 text-start">
            <Trans id="portal.history.decision">Your decision</Trans>
          </th>
          <th className="py-2 text-start">
            <Trans id="portal.history.date">Date</Trans>
          </th>
        </tr>
      </thead>
      <tbody>
        {items.map((item) => (
          <tr key={item.request_id} data-testid="portal-history-row" className="border-t border-border">
            <td className="py-3 pe-5">
              <Link
                to={`/portal/r/${item.request_id}`}
                className="inline-flex min-h-6 pointer-coarse:min-h-11 items-center text-link underline"
                dir="auto"
              >
                {item.preview === "" ? (
                  <Trans id="portal.card.no_text">A post without text</Trans>
                ) : (
                  item.preview
                )}
              </Link>
            </td>
            <td className="py-3 pe-5" data-testid="portal-history-decision" data-decision={item.decision}>
              <DecisionWord decision={item.decision} />
            </td>
            {/* This table has no box that scrolls, so a phone is not made to hold the column open. */}
            <td className="py-3 sm:min-w-52" data-testid="portal-history-date">
              {item.decided_at === null ? null : both(item.decided_at)}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

// Nothing to decide here; the client opens one to see it or to hold it. Read on its own, so a failure here leaves
// the list of what waits for a decision in place.
function Unsent({ stamp }: { stamp: number }) {
  // A new stamp reads the list again with what is on screen left in place.
  const { state, reload } = usePortalLoad(() => readList("unsent"), `unsent-${stamp}`);
  const prefs = useFormatPrefs();
  if (state.status === "failed") return <PortalFailure error={state.error} onRetry={reload} />;
  if (state.status === "loading" || state.data.length === 0) return null;
  const items = [...state.data].sort((a, b) => String(a.due_at).localeCompare(String(b.due_at)));
  return (
    <section className="flex flex-col gap-3" data-testid="portal-unsent">
      <h2 className="font-heading text-lg">
        <Trans id="portal.group.unsent">Approved, not sent yet</Trans>{" "}
        <span className="text-text-muted">({formatNumber(items.length, prefs)})</span>
      </h2>
      <ul className="flex flex-col gap-3">
        {items.map((item) => (
          <Card key={item.request_id} item={item} dated selected={null} onSelect={() => undefined} />
        ))}
      </ul>
    </section>
  );
}

function ListPage({ decided }: { decided: boolean }) {
  const group = decided ? "decided" : "waiting";
  const { state, reload, refresh } = usePortalLoad(() => readList(group), `list-${group}`);
  const [approvals, setApprovals] = useState(0);
  const approved = () => {
    refresh();
    setApprovals((count) => count + 1);
  };
  if (state.status === "failed") return <PortalFailure error={state.error} onRetry={reload} />;
  if (state.status === "loading") {
    return <LoadingStatus shape="rows" label={<Trans id="system.loading">Loading</Trans>} retry={reload} />;
  }
  return (
    <>
      <h1
        className="font-heading text-2xl"
        data-testid={decided ? "portal-decided-title" : "portal-waiting-title"}
      >
        {decided ? (
          <Trans id="portal.history.title">Decided</Trans>
        ) : (
          <Trans id="portal.waiting.title">Waiting for you</Trans>
        )}
      </h1>
      {decided ? <Decided items={state.data} /> : <Waiting items={state.data} reload={approved} />}
      {decided ? null : <Unsent stamp={approvals} />}
    </>
  );
}

export const WaitingPage = () => <ListPage decided={false} />;
export const DecidedPage = () => <ListPage decided />;
