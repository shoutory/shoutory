import { Trans } from "@lingui/react/macro";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { Button } from "./button";

const SKELETON_DELAY_MS = 300;
const STILL_LOADING_MS = 10_000;

export type LoadingShape = "rows" | "cards" | "table" | "form" | "detail" | "month" | "week" | "board";

// The pulse is slow, and still under reduced motion, which ends every animation at once. A block has the corners of
// what comes in its place.
const BLOCK = "animate-pulse rounded-md bg-surface-2";
const CARD_BLOCK = "animate-pulse rounded-lg bg-surface-2";
const count = (length: number) => Array.from({ length }, (_, index) => index);

// Static blocks sized like what the screen shows once it has loaded, so nothing moves when the data arrives.
function Blocks({ shape }: { shape: LoadingShape }) {
  switch (shape) {
    case "rows":
      return (
        <div className="flex flex-col gap-3">
          {count(5).map((key) => (
            <div key={key} className={`h-24 ${CARD_BLOCK}`} />
          ))}
        </div>
      );
    case "cards":
      return (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-[repeat(auto-fill,minmax(10rem,1fr))]">
          {count(12).map((key) => (
            <div key={key} className={`h-20 sm:aspect-square sm:h-auto ${CARD_BLOCK}`} />
          ))}
        </div>
      );
    case "table":
      return (
        <div className="flex flex-col gap-2">
          <div className={`h-10 ${BLOCK}`} />
          {count(8).map((key) => (
            <div key={key} className={`h-13 ${BLOCK}`} />
          ))}
        </div>
      );
    case "form":
      return (
        <div className="flex max-w-prose flex-col gap-5">
          {count(4).map((key) => (
            <div key={key} className="flex flex-col gap-2">
              <div className={`h-4 w-32 ${BLOCK}`} />
              <div className={`h-10 ${BLOCK}`} />
            </div>
          ))}
        </div>
      );
    case "detail":
      return (
        <div className="flex flex-col gap-3">
          <div className={`h-16 ${CARD_BLOCK}`} />
          <div className={`h-32 ${CARD_BLOCK}`} />
        </div>
      );
    case "board":
      return (
        <div className="flex flex-col gap-6 md:flex-row md:items-start">
          {count(4).map((key) => (
            <div key={key} className="flex min-w-0 flex-col gap-3 md:w-72 md:shrink-0">
              <div className={`h-7 w-32 ${BLOCK}`} />
              <div className={`h-24 ${CARD_BLOCK}`} />
              <div className={`h-24 ${CARD_BLOCK}`} />
            </div>
          ))}
        </div>
      );
    case "month":
      return (
        <div className="grid grid-cols-7 gap-1">
          {count(42).map((key) => (
            <div key={key} className={`h-20 ${BLOCK}`} />
          ))}
        </div>
      );
    case "week":
      return (
        <div className="grid grid-cols-7 gap-1">
          {count(7).map((key) => (
            <div key={`day-${key}`} className={`h-8 ${BLOCK}`} />
          ))}
          {count(42).map((key) => (
            <div key={key} className={`h-16 ${BLOCK}`} />
          ))}
        </div>
      );
  }
}

/**
 * Whether every first read of a screen has ended (a failed one has). Once true it stays true, so a read made again later
 * keeps its own place instead of sending the screen back to its placeholder.
 */
export function useFirstSettled(statuses: readonly string[]): boolean {
  const [seen, setSeen] = useState(false);
  const now = statuses.every((status) => status !== "loading");
  if (now && !seen) setSeen(true);
  return seen || now;
}

/**
 * True two frames after `ready` became true. A library that lays its content out again a moment after it first draws
 * (the calendar grid, the board's list of cards) is rendered hidden until then, behind the placeholder, so the person
 * never sees the first layout and nothing visible moves.
 */
export function useSettled(ready: boolean): boolean {
  const [settled, setSettled] = useState(false);
  useEffect(() => {
    if (!ready) {
      setSettled(false);
      return;
    }
    let second = 0;
    const first = requestAnimationFrame(() => {
      second = requestAnimationFrame(() => setSettled(true));
    });
    return () => {
      cancelAnimationFrame(first);
      cancelAnimationFrame(second);
    };
  }, [ready]);
  return settled;
}

// Quiet for the first 300 ms so a fast answer never flashes or announces anything; then the shape of the page and its
// label (for screen readers only) arrive together, and after 10 s "Still loading" and a retry join them at the top of the
// same frame. The region is there from the first moment, so what follows it never moves.
export function LoadingStatus({
  label,
  shape,
  retry,
  reserve,
}: {
  label: ReactNode;
  shape: LoadingShape;
  /** Runs the screen's query again; without it Retry reloads the page. */
  retry?: () => void;
  /** A min-height class for the room the loaded view takes: the region keeps it from the first moment and the blocks are cut to it. */
  reserve?: string;
}) {
  const [stage, setStage] = useState<"quiet" | "loading" | "slow">("quiet");
  const [attempt, setAttempt] = useState(0);
  const region = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const first = setTimeout(() => setStage("loading"), SKELETON_DELAY_MS);
    return () => clearTimeout(first);
  }, []);
  useEffect(() => {
    void attempt;
    const second = setTimeout(() => setStage("slow"), STILL_LOADING_MS);
    return () => clearTimeout(second);
  }, [attempt]);
  // The pressed Retry leaves with "Still loading", so focus goes to the region, which stays while the read runs again.
  const again = () => {
    setStage("loading");
    setAttempt((now) => now + 1);
    region.current?.focus();
    (retry ?? (() => window.location.reload()))();
  };
  return (
    <div
      ref={region}
      tabIndex={-1}
      role="status"
      aria-busy="true"
      className={`flex flex-col gap-3 ${reserve ?? ""}`}
    >
      {stage === "slow" ? (
        <div className="flex flex-col items-start gap-3">
          <Trans id="shell.still_loading">Still loading</Trans>
          <Button onPress={again}>
            <Trans id="system.error.retry">Retry</Trans>
          </Button>
        </div>
      ) : null}
      {stage === "quiet" ? null : (
        <>
          <span className="sr-only">{label}</span>
          <div aria-hidden="true" className={reserve ? "min-h-0 grow basis-0 overflow-hidden" : undefined}>
            <Blocks shape={shape} />
          </div>
        </>
      )}
    </div>
  );
}
