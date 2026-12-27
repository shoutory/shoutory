import type { AuthorizedScope } from "@shoutory/core/authz/scope";
import type { ReasonCode } from "@shoutory/core/reasons/catalog";
import type { TenantTx } from "@shoutory/db/context";
import { definerRefusal } from "../../errors/definer-refusal.js";
import { Refusal } from "../../errors/refusal.js";
import type { Logger } from "../../logging/logger.js";

export type Mode = "store" | "no_answer";

/** The one place a route enters its workspace: each call is its own transaction, a write when the method changes data. */
export type Enter = <T>(
  method: string,
  run: (tx: TenantTx, scope: AuthorizedScope) => Promise<T>,
) => Promise<T>;

/** What a split route gets: the finisher for its marked call, and the report that a write call committed. */
interface SplitHooks {
  readonly finish: Finisher;
  readonly committed: () => void;
}

interface IdempotentCall {
  readonly mode: Mode;
  readonly key: string;
  readonly workspaceId: string;
  readonly hash: Buffer;
  readonly method: string;
  readonly enter: Enter;
  readonly logger: Logger;
  /**
   * A route in one transaction runs its handler and builds the answer in it. A split route reaches the database in
   * several calls, each its own transaction; its last write call stores the answer.
   */
  readonly route:
    | { readonly split: false; readonly run: (tx: TenantTx, scope: AuthorizedScope) => Promise<Response> }
    | { readonly split: true; readonly run: (hooks: SplitHooks) => Promise<unknown> };
}

/** Stores the answer in the transaction that wrote the effect, so the two commit or roll back together. */
type Finisher = (tx: TenantTx, answer: Response) => Promise<void>;

interface Begun {
  readonly outcome: "started" | "replay" | "in_flight" | "mismatch" | "consumed";
  readonly holder: string | null;
  readonly response_status: number | null;
  readonly response_body: unknown;
  readonly response_headers: Record<string, string>;
}

const REPLAY_HEADERS = ["etag", "location", "content-type"] as const;
const RETRY_AFTER_SECONDS = 2;
const CHECK_VIOLATION = "23514";

const conflict = (reason: ReasonCode): Refusal =>
  new Refusal("conflict", `idempotency key: ${reason}`, {
    details: { reason },
    ...(reason === "idempotency_key_in_flight" ? { retryAfterSeconds: RETRY_AFTER_SECONDS } : {}),
  });

function replayOf(found: Begun): Response {
  const headers = new Headers(found.response_headers);
  headers.set("idempotent-replayed", "true");
  const body = found.response_body === null ? null : JSON.stringify(found.response_body);
  return new Response(body, { status: found.response_status ?? 200, headers });
}

function refusalOf(found: Begun): Refusal | undefined {
  if (found.outcome === "mismatch") {
    return new Refusal("unprocessable_content", "idempotency key: reused", {
      details: { reason: "idempotency_key_reused" },
    });
  }
  if (found.outcome === "in_flight") return conflict("idempotency_key_in_flight");
  if (found.outcome === "consumed") return conflict("idempotency_key_consumed");
  return undefined;
}

async function stored(answer: Response): Promise<{ body: unknown; headers: Record<string, string> }> {
  const headers: Record<string, string> = {};
  for (const name of REPLAY_HEADERS) {
    const value = answer.headers.get(name);
    if (value !== null) headers[name] = value;
  }
  const text = await answer.clone().text();
  return { body: text === "" ? null : JSON.parse(text), headers };
}

function finisherOf(call: IdempotentCall, holder: string): Finisher {
  return async (tx, answer) => {
    const kept = call.mode === "store" ? await stored(answer) : { body: null, headers: {} };
    try {
      await tx.query("SELECT app.idem_finish($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb)", [
        call.workspaceId,
        call.key,
        call.hash,
        holder,
        call.mode === "store" ? answer.status : null,
        JSON.stringify(kept.body),
        JSON.stringify(kept.headers),
      ]);
    } catch (error) {
      if ((error as { code?: unknown }).code === CHECK_VIOLATION)
        throw new Refusal("internal_error", "the answer is over the stored limit", { cause: error });
      throw error;
    }
  };
}

// A stale holder has lost its key to a request that took it over: its effect rolled back, and the caller is told to retry.
function staleHolder(error: unknown): Refusal | undefined {
  const refused = (error as { code?: unknown }).code === "SH409" ? definerRefusal(error) : undefined;
  if (refused?.details?.reason !== "in_flight") return undefined;
  return new Refusal("conflict", refused.message, {
    details: refused.details,
    retryAfterSeconds: RETRY_AFTER_SECONDS,
    cause: error,
  });
}

// The effect rolled back, so the key is freed and a retry runs fresh. On a split route an earlier call may have
// committed, and a retry would run it twice, so the key then stays until its lease ends.
async function release(
  call: IdempotentCall,
  holder: string,
  error: unknown,
  committedBefore: boolean,
): Promise<unknown> {
  const stale = staleHolder(error);
  if (stale) return stale;
  if (committedBefore) return error;
  try {
    await call.enter(call.method, async (tx) => {
      await tx.query("SELECT app.idem_release($1, $2, $3)", [call.workspaceId, call.key, holder]);
    });
  } catch (releaseError) {
    call.logger.warn(
      { err: releaseError },
      "an idempotency key could not be released; it ends with its lease",
    );
  }
  return error;
}

export async function runIdempotent(call: IdempotentCall): Promise<Response> {
  const found = await call.enter(call.method, async (tx) => {
    const rows = await tx.query<Begun>("SELECT * FROM app.idem_begin($1, $2, $3)", [
      call.workspaceId,
      call.key,
      call.hash,
    ]);
    return rows.rows[0] as Begun;
  });
  const refused = refusalOf(found);
  if (refused) throw refused;
  if (found.outcome === "replay") return replayOf(found);
  const holder = found.holder as string;
  const finish = finisherOf(call, holder);
  let committedBefore = false;
  try {
    const { route } = call;
    if (!route.split) {
      return await call.enter(call.method, async (tx, scope) => {
        const answer = await route.run(tx, scope);
        await finish(tx, answer);
        return answer;
      });
    }
    let answered: Response | undefined;
    await route.run({
      finish: async (tx, answer) => {
        await finish(tx, answer);
        answered = answer;
      },
      committed: () => {
        committedBefore = true;
      },
    });
    if (!answered) throw new Error("an idempotent split route must store its answer in a write call");
    return answered;
  } catch (error) {
    throw await release(call, holder, error, committedBefore);
  }
}
