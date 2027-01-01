import { useEffect, useState } from "react";
import { Temporal } from "temporal-polyfill";
import { z } from "zod";
import { readZone } from "../../account/prefs";
import { ApiError, keyedPost } from "../../http/client";
import { shownZone } from "../../zones/known-zone";
import type { ListRow } from "./post-facts";

// The posts chosen on the list and what is done to them. A post that was refused stays chosen.

// What a bulk call answers: one row for every post asked about.
const bulkSchema = z.object({
  rows: z.array(
    z.object({
      post_id: z.string(),
      outcome: z.enum(["done", "refused"]),
      reason: z.string().optional(),
      state: z.enum(["scheduled", "needs_approval"]).optional(),
      restored: z.enum(["restored", "needs_approval", "restored_as_draft"]).optional(),
      gone: z.enum(["slot_taken", "time_passed", "approval_ended", "no_approver"]).optional(),
    }),
  ),
});
type BulkRow = z.infer<typeof bulkSchema>["rows"][number];
export interface Outcome extends BulkRow {
  name: string | null;
}

/** The most posts one call takes. */
export const BULK_MAX = 100;
const UNDO_MS = 10 * 60_000;

// The earliest time a post still waits for; none when nothing of it is waiting.
function firstWaiting(row: ListRow) {
  return row.targets
    .filter((one) => one.schedule_state !== "draft" && one.schedule_state !== "settled")
    .flatMap((one) => (one.due_at === null ? [] : [{ at: one.due_at, zone: one.due_tz }]))
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at))[0];
}

// The day, in its own zone, of the post that goes out first among these.
function earliestDay(rows: readonly ListRow[]): string | undefined {
  const first = rows
    .flatMap((row) => firstWaiting(row) ?? [])
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at))[0];
  if (first === undefined) return undefined;
  const there = Temporal.Instant.from(first.at).toZonedDateTimeISO(shownZone(first.zone ?? readZone()));
  return there.toPlainDate().toString();
}

interface Options {
  ws: string;
  nameOf: (id: string) => string | null;
  /** Called when the list on screen is behind: with the posts the server changed, if any. */
  onStale: (done: ReadonlySet<string>) => void;
}

const stale = (row: BulkRow) => row.outcome === "done" || row.reason === "version_changed";

// A bulk action may take several calls. Each is safe to retry, and its outcomes carry the name each post had when it
// was asked about. A call that fails leaves the outcomes of the ones before it.
function useBulkCall({ ws, nameOf, onStale }: Options) {
  const [post] = useState(keyedPost);
  const [outcomes, setOutcomes] = useState<Outcome[]>([]);
  const [failed, setFailed] = useState<ApiError | null>(null);
  const [busy, setBusy] = useState(false);
  const named = (rows: BulkRow[]) => rows.map((row) => ({ ...row, name: nameOf(row.post_id) }));

  const call = async (action: string, bodies: readonly unknown[], local: BulkRow[] = []) => {
    setBusy(true);
    setFailed(null);
    setOutcomes([]);
    let all: Outcome[] = [];
    try {
      for (const body of bodies) {
        const answer = await post(bulkSchema, `/api/v1/workspaces/${ws}/post-bulk/${action}`, body);
        all = [...all, ...named(answer.rows)];
        setOutcomes(all);
      }
      all = [...all, ...named(local)];
      setOutcomes(all);
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      setFailed(error);
    } finally {
      setBusy(false);
    }
    if (all.some(stale)) {
      onStale(new Set(all.filter((row) => row.outcome === "done").map((row) => row.post_id)));
    }
    return all;
  };
  return { call, outcomes, failed, busy, show: (rows: BulkRow[]) => setOutcomes(named(rows)) };
}

// The deleted posts an undo is still offered for, by id with the name each had. A later delete adds to the offer, and
// the server says which of the older ones are too late.
function useUndoable() {
  const [undoable, setUndoable] = useState<ReadonlyMap<string, string | null>>(new Map());
  useEffect(() => {
    if (undoable.size === 0) return;
    const timer = setTimeout(() => setUndoable(new Map()), UNDO_MS);
    return () => clearTimeout(timer);
  }, [undoable]);
  return [undoable, setUndoable] as const;
}

// The choice is of posts in sight: it keeps only ids, reads each row from the list as it is now, and ends when the
// person looks at something else.
function useChoice(rows: readonly ListRow[] | null, view: string) {
  const [ids, setIds] = useState<ReadonlySet<string>>(new Set());
  // The question keeps the posts as they were sent: a list read again may no longer reach them.
  const [reset, setReset] = useState<{ days: number; rows: readonly ListRow[] } | null>(null);
  const [seen, setSeen] = useState({ view, rows: rows ?? [] });
  // While the list reads again the rows of before stand, so the bar and what is typed in it stay.
  if (seen.view !== view) {
    setSeen({ view, rows: rows ?? [] });
    setIds(new Set());
    setReset(null);
  } else if (rows !== null && rows !== seen.rows) setSeen({ view, rows });
  const among = (chosen: ReadonlySet<string>) => seen.rows.filter((row) => chosen.has(row.id));
  const choose = (row: ListRow, on: boolean) =>
    setIds((now) => {
      const next = new Set(now);
      if (on) next.add(row.id);
      else next.delete(row.id);
      return next;
    });
  return {
    picked: among(ids),
    covered: reset,
    setReset,
    choose,
    drop: (gone: ReadonlySet<string>) => {
      setIds((now) => new Set([...now].filter((id) => !gone.has(id))));
      setReset((now) => now && { ...now, rows: now.rows.filter((row) => !gone.has(row.id)) });
    },
    clear: () => setIds(new Set()),
  };
}

// A post that is out, or may be, is never deleted from the list: its delete on the channel is on the post itself.
const MAY_BE_OUT: ReadonlySet<string> = new Set([
  "published",
  "unknown_external_state",
  "reconciling",
  "unverified",
  "superseded_after_unknown_outcome",
]);
const deletable = (row: ListRow) =>
  row.targets.every((one) => one.published_at === null && !MAY_BE_OUT.has(one.operation_state ?? ""));

// What a move sends, and the posts that have no time to move from.
function movesOf(picked: readonly ListRow[]) {
  const timed = picked.flatMap((row) => {
    const due = firstWaiting(row);
    return due === undefined ? [] : [{ post_id: row.id, first_due_at: due.at }];
  });
  const local = picked
    .filter((row) => firstWaiting(row) === undefined)
    .map((row) => ({ post_id: row.id, outcome: "refused" as const, reason: "post_not_scheduled" }));
  return { timed, local };
}

const inCalls = (ids: readonly string[]) =>
  Array.from({ length: Math.ceil(ids.length / BULK_MAX) }, (_, at) => ({
    post_ids: ids.slice(at * BULK_MAX, (at + 1) * BULK_MAX),
  }));

// A delete and its undo, and a count of the answers to them, so the screen can follow each one with the focus.
function useRemoval(call: ReturnType<typeof useBulkCall>["call"], offer: ReturnType<typeof useUndoable>) {
  const [undoable, setUndoable] = offer;
  const [followed, setFollowed] = useState(0);
  const remove = async (ids: readonly string[]) => {
    const answered = await call("delete", [{ post_ids: ids }]);
    setFollowed((now) => now + 1);
    const gone = answered.filter((row) => row.outcome === "done");
    if (gone.length > 0)
      setUndoable((now) => new Map([...now, ...gone.map((row) => [row.post_id, row.name] as const)]));
  };
  const undo = async () => {
    const answered = await call("undo", inCalls([...undoable.keys()]));
    const over = new Set(answered.map((row) => row.post_id));
    setUndoable((now) => new Map([...now].filter(([id]) => !over.has(id))));
    setFollowed((now) => now + 1);
  };
  return { remove, undo, followed };
}

export function useBulk(ws: string, rows: readonly ListRow[] | null, view: string, reload: () => void) {
  const choice = useChoice(rows, view);
  const offer = useUndoable();
  const [undoable] = offer;
  const { call, show, outcomes, failed, busy } = useBulkCall({
    ws,
    nameOf: (id) =>
      [...(rows ?? []), ...(choice.covered?.rows ?? [])].find((one) => one.id === id)?.excerpt ??
      undoable.get(id) ??
      null,
    onStale: (done) => {
      choice.drop(done);
      reload();
    },
  });
  const pickedIds = () => choice.picked.map((row) => row.id);

  const move = async (days: number, from: readonly ListRow[], confirmed = false) => {
    choice.setReset(null);
    const { timed, local } = movesOf(from);
    if (timed.length === 0) return show(local);
    const confirm = confirmed ? { confirm_approval_reset: true } : {};
    const body = { shift_days: days, posts: timed, ...confirm };
    const answered = await call("reschedule", [body], local);
    const covered = answered.filter((one) => one.reason === "approval_reset_needs_confirm");
    const asked = new Set(covered.map((one) => one.post_id));
    if (asked.size > 0) choice.setReset({ days, rows: from.filter((row) => asked.has(row.id)) });
  };

  const { remove, undo, followed } = useRemoval(call, offer);

  return {
    chosen: new Set(pickedIds()),
    earliest: earliestDay(choice.picked),
    deletable: choice.picked.some(deletable),
    remove: () => remove(pickedIds()),
    ...{ outcomes, failed, busy, followed, undo },
    reset: choice.covered,
    choose: choice.choose,
    undoable: undoable.size,
    clear: choice.clear,
    move: (days: number) => move(days, choice.picked),
    confirmReset: () =>
      choice.covered === null ? undefined : move(choice.covered.days, choice.covered.rows, true),
    label: (id: string) => call("label", [{ post_ids: pickedIds(), label_ids: [id] }]),
  };
}
export type Bulk = ReturnType<typeof useBulk>;
