import { Trans } from "@lingui/react/macro";
import { createContext, type ReactNode, useCallback, useContext, useEffect, useMemo, useState } from "react";
import type { z } from "zod";
import { BACKGROUND_READ, causesSchema } from "../admin/causes";
import { ApiError, request } from "../http/client";

const READ_EVERY_MS = 60_000;

/** `unasked` until an answer came, `unread` where no answer could say whether something needs the operator. */
type State = "unasked" | "quiet" | "needs" | "unread";

function stateOf({ list, unavailable }: z.infer<typeof causesSchema>): State {
  if (list === null) return "unread";
  if (list.length > 0) return "needs";
  return unavailable.length > 0 ? "unread" : "quiet";
}

const AttentionContext = createContext<{ state: State; again: () => void }>({
  state: "unasked",
  again: () => undefined,
});

export const useAttention = () => useContext(AttentionContext);

// Read apart from the page's own loaders, so the shell never waits for it and its failure costs nothing but the dot.
function useCauses(asked: boolean): { state: State; again: () => void } {
  const [state, setState] = useState<State>("unasked");
  const [turn, setTurn] = useState(0);
  useEffect(() => {
    if (!asked) return;
    void turn;
    let current = true;
    const read = () =>
      request(causesSchema, "/api/v1/admin/monitoring/attention", BACKGROUND_READ).then(
        (answer) => {
          if (current) setState(stateOf(answer));
        },
        (error: unknown) => {
          // An ended session is left to the next thing the person does: a timer takes nobody off their page.
          if (!(error instanceof ApiError)) throw error;
          if (current) setState("unread");
        },
      );
    void read();
    const timer = setInterval(() => void read(), READ_EVERY_MS);
    return () => {
      current = false;
      clearInterval(timer);
    };
  }, [asked, turn]);
  const again = useCallback(() => setTurn((now) => now + 1), []);
  return useMemo(() => ({ state: asked ? state : "unasked", again }), [asked, state, again]);
}

export function AttentionProvider({ asked, children }: { asked: boolean; children: ReactNode }) {
  return <AttentionContext value={useCauses(asked)}>{children}</AttentionContext>;
}

/** A dot with words of its own, shown only while something needs the operator. */
export function AttentionDot() {
  if (useAttention().state !== "needs") return null;
  return (
    <>
      <span
        data-testid="attention-dot"
        aria-hidden="true"
        className="ms-2 inline-block size-2 rounded-full bg-danger"
      />
      <span className="sr-only">
        {" "}
        <Trans id="admin.monitoring.needs_you">Needs you</Trans>
      </span>
    </>
  );
}
