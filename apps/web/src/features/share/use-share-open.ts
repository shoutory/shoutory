import { useCallback, useEffect, useState } from "react";
import { z } from "zod";
import { useActions } from "../../auth/auth-frame";
import { useMailedToken } from "../../auth/link-token";
import { ApiError, request } from "../../http/client";

const pageSchema = z.object({ nonce: z.string() });
const answerSchema = z.object({ state: z.enum(["opened", "dead", "consumed", "unavailable"]) });

export type ShareKind = "calendar" | "preview" | "connect";
export type SharePhase =
  | "loading"
  | "ready"
  | "opened"
  | "dead"
  | "used"
  | "unavailable"
  | "stale"
  | "failed";

// A link is opened by a press, never by loading the page: the token waits in memory (the address bar is cleaned at
// once) and travels once, with the nonce the page was loaded with. A person who comes back without a token reads the
// content with the cookie the open set; a refusal there is the one dead text, whatever ended the session.
export function useShareOpen(kind: ShareKind, probe: () => Promise<unknown>) {
  const token = useMailedToken();
  const [phase, setPhase] = useState<SharePhase>("loading");
  const [nonce, setNonce] = useState("");
  const [remember, setRemember] = useState(false);
  const actions = useActions((error) => {
    if (error.details?.reason === "no_nonce") setPhase("stale");
  });
  const load = useCallback(async () => {
    setPhase("loading");
    try {
      if (token === null) {
        await probe();
        setPhase("opened");
        return;
      }
      setNonce((await request(pageSchema, "/api/share/page")).nonce);
      setPhase("ready");
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      setPhase(error.state === "session_expired" ? "dead" : "failed");
    }
  }, [token, probe]);
  useEffect(() => {
    void load();
  }, [load]);
  const open = () =>
    actions.run("open", async () => {
      const answer = await request(answerSchema, "/api/share/open", {
        method: "POST",
        body: { token, kind, nonce, remember },
      });
      setPhase(answer.state === "consumed" ? "used" : answer.state);
    });
  return { phase, setPhase, remember, setRemember, actions, load, open };
}

export type ShareOpen = ReturnType<typeof useShareOpen>;
