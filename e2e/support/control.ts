import { simulators } from "../fixtures/simulators";

interface Fault {
  readonly kind: "respond" | "hang" | "truncate";
  readonly status?: number;
  readonly afterEffect?: boolean;
  readonly retryAfter?: string;
  readonly effectDelayMs?: number;
}
type Provider = "telegram" | "discord" | "mastodon" | "bluesky";
type Operation = "commit" | "readBack" | "delete" | "edit" | "upload" | "poll";

export interface Seen {
  readonly effects: number;
  readonly stored: ReadonlyArray<{ externalId: string; text: string }>;
  readonly requests: number;
  readonly issued: readonly string[];
}

// The simulators' control listener is the only way to arm, hold or read them; its token is in the runner's facts and in
// the simulators container, never in the app's.
async function call(body: Record<string, unknown>): Promise<unknown> {
  const { controlPort, controlToken } = simulators();
  const answer = await fetch(`http://127.0.0.1:${controlPort}/control`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-control-token": controlToken },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
  if (!answer.ok) throw new Error(`the control answered ${answer.status} to ${String(body.do)}`);
  return answer.json();
}

const arm = (provider: Provider, operation: Operation, fault: Fault) =>
  call({ do: "arm", provider, operation, fault });

/** The next answer of a provider is a failure whose effect already happened (an unclear outcome for the app). */
export const armUnclearCommit = (provider: Provider) =>
  arm(provider, "commit", { kind: "respond", status: 502, afterEffect: true });

/** Holds every read of one post at the PDS until `release`; the post stays readable, only the answer waits. */
export const holdBlueskyReads = () =>
  call({
    do: "hold",
    rule: { host: "pds.example", method: "GET", path: "/xrpc/com.atproto.repo.getRecord" },
  });
export const release = () => call({ do: "hold", rule: null });

export const say = (chat: { id: number; type: "channel" | "supergroup"; title: string }, text: string) =>
  call({ do: "say", chat, text });
export const seen = async (): Promise<Record<Provider, Seen>> =>
  (await call({ do: "state" })) as Record<Provider, Seen>;
