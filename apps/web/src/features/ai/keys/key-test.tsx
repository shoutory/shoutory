import { Trans, useLingui } from "@lingui/react/macro";
import { useRef, useState } from "react";
import { ApiError, outcomeUnknown, request } from "../../../http/client";
import { changeCopy } from "../../../ui/change-actions";
import { isolate } from "../../../ui/dir-text";
import { type Verdict, verdictSchema } from "./keys-data";

// A test changes nothing, so a lost answer is mended by testing again, not by reloading to check.
const LOST = {
  what: <Trans id="ai.keys.test_lost.what">We got no answer to the test</Trans>,
  meaning: <Trans id="ai.keys.test_lost.meaning">Test the key again.</Trans>,
};

export const testCopy = (error: ApiError) => (outcomeUnknown(error) ? LOST : changeCopy(error));

/** One key test at a time. `clear` also drops the answer of a test still running: it was about another key. */
export function useKeyTest(base: string, onRefused?: (error: ApiError) => void) {
  const [busy, setBusy] = useState(false);
  const [verdict, setVerdict] = useState<Verdict | null>(null);
  const [failure, setFailure] = useState<ApiError | null>(null);
  const asked = useRef(0);
  const clear = () => {
    asked.current += 1;
    setBusy(false);
    setVerdict(null);
    setFailure(null);
  };
  const run = async (body: unknown) => {
    clear();
    setBusy(true);
    const mine = asked.current;
    try {
      const answer = await request(verdictSchema, `${base}/test`, { method: "POST", body });
      if (mine === asked.current) setVerdict(answer.verdict);
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      if (mine !== asked.current) return;
      // The server's own limit on tests says the same thing as the provider's.
      if (error.code === "too_many_requests") setVerdict("rate_limited");
      else {
        setFailure(error);
        onRefused?.(error);
      }
    }
    if (mine === asked.current) setBusy(false);
  };
  return { busy, verdict, failure, run, clear };
}

export function useVerdictWords(vendor: string): Record<Verdict, string> {
  const { t } = useLingui();
  const name = isolate(vendor);
  return {
    ok: t({ id: "ai.keys.ok", message: "Key works." }),
    rejected_key: t({
      id: "ai.keys.rejected_key",
      message: `${name} refused this key. Check that you copied all of it.`,
    }),
    unreachable: t({
      id: "ai.keys.unreachable",
      message: `We could not reach ${name}. Check the address and try again.`,
    }),
    blocked_address: t({ id: "ai.keys.blocked_address", message: "This address is not allowed." }),
    redirect: t({
      id: "ai.keys.redirect",
      message: `${name} sent us to another address, and we do not follow it. Use the final address.`,
    }),
    rate_limited: t({ id: "ai.keys.rate_limited", message: "Too many tests. Try again in a minute." }),
    bad_answer: t({
      id: "ai.keys.bad_answer",
      message: `We could not read the answer from ${name}. Check that the address is an OpenAI-compatible API.`,
    }),
  };
}
