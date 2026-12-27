import { useState } from "react";
import { ApiError, keyedPost, outcomeUnknown } from "../../http/client";
import { applied, arrangedSchema, type Move, type Queued } from "./arrange";

// A number: the moved posts that now wait for approval.
export type Note = "moved" | "changed" | "unknown" | number | null;

interface Options {
  path: string;
  data: Queued;
  show: (data: Queued) => void;
  refresh: () => void;
  onVersion: (version: number) => void;
}

// A move shows at once and is taken back when the server refuses it.
export function useArrange({ path, data, show, refresh, onVersion }: Options) {
  const [post] = useState(keyedPost);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<Note>(null);
  const [refused, setRefused] = useState<ApiError | null>(null);
  const [asking, setAsking] = useState<{ moves: Move[]; count: number } | null>(null);

  const failed = (error: ApiError, moves: Move[]) => {
    const reason = error.details?.reason;
    show(data);
    if (reason === "approval_reset_needs_confirm") {
      setAsking({ moves, count: Number(error.details?.count) });
    } else if (reason === "version_changed" || outcomeUnknown(error)) {
      setNote(reason === "version_changed" ? "changed" : "unknown");
      refresh();
    } else setRefused(error);
  };

  const move = async (moves: Move[], confirmed = false) => {
    if (moves.length === 0 || busy) return;
    setBusy(true);
    setNote(null);
    setRefused(null);
    setAsking(null);
    show({ ...data, posts: applied(data.posts, moves) });
    try {
      const done = await post(arrangedSchema, path, {
        version: data.version,
        moves,
        ...(confirmed ? { confirm_approval_reset: true } : {}),
      });
      show({ ...data, version: done.version, posts: applied(data.posts, done.moved) });
      onVersion(done.version);
      setNote(done.moved.filter((one) => one.outcome === "needs_approval").length || "moved");
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      failed(error, moves);
    } finally {
      setBusy(false);
    }
  };
  return { move, busy, note, refused, asking, cancel: () => setAsking(null) };
}
