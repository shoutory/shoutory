import type { AccountAccess, AdapterContext, ProviderAdapter } from "../adapter.js";
import { type EgressPolicy, egressFetch } from "../egress/client.js";
import { fetchOf } from "../egress/fetch-adapter.js";
import { compareExchanges } from "./compare.js";
import type { ProviderFacts } from "./plan.js";
import { loadRecordedAnswers } from "./recorded/loader.js";
import type { RecordedExchange } from "./recorded/scrubber.js";

export type PostSettings = Readonly<Record<string, string | number | boolean>>;

/** What a scenario may use; a scenario never reaches the network any other way than `context.fetch`. */
export interface ScenarioContext {
  readonly adapter: ProviderAdapter;
  readonly context: AdapterContext;
  readonly account: AccountAccess;
  /** The same account with a credential the provider no longer takes. */
  readonly badAccount: AccountAccess;
  /** The settings of a write that stays private or unlisted where the provider has such a mode. */
  readonly settings: PostSettings;
  /** Ids carried from phase one to phase two; held outside the repository by the script. */
  readonly state: Map<string, string>;
  /** A simulator run moves its clock; a live run waits between its two phases instead. */
  elapse(milliseconds: number): void;
  /** Returns when a person has said the post was seen; a simulator run returns at once. */
  confirmSeen(what: string): Promise<void>;
}

export interface Scenario {
  readonly id: string;
  readonly title: string;
  readonly phase: 1 | 2;
  run(scenario: ScenarioContext): Promise<void>;
}

export interface SimulatorHandle {
  readonly account: AccountAccess;
  readonly badAccount: AccountAccess;
  readonly url: string;
  close(): Promise<void>;
}

export interface Clock {
  now(): Date;
  elapse(milliseconds: number): void;
}

/** What a provider package exports for a run: its facts, its scenarios and how to reach a simulator. */
export interface ProviderConformance {
  readonly facts: ProviderFacts;
  readonly adapter: ProviderAdapter;
  /** Where a live run may send its requests, from the provider's manifest and the account's host. */
  readonly egress: (credentials: Readonly<Record<string, string>>) => EgressPolicy["request"];
  readonly settings: (visibility: "private" | "public") => PostSettings;
  readonly scenarios: readonly Scenario[];
  /** Reads what the facts say the run verifies, before any write; answers why the run must stop, or nothing. */
  verify?(scenario: ScenarioContext): Promise<string | undefined>;
  startSimulator(clock: Clock): Promise<SimulatorHandle>;
  /** The accounts of a live run from the values of a credential file. */
  liveAccounts(credentials: Readonly<Record<string, string>>): {
    readonly account: AccountAccess;
    readonly badAccount: AccountAccess;
  };
}

export interface RunMode {
  readonly kind: "live";
  readonly policy: EgressPolicy;
}

// A live run reaches the network only through the production egress client under the operator's policy.
// A simulator run is given its own fetch by the caller, so no other network call lives here.
export function fetchFor(mode: RunMode): typeof fetch {
  return fetchOf((request) => egressFetch(request, mode.policy));
}

// Puts the given fetch behind the adapter production sends through, so a test or a simulator run refuses every request
// that the real transport would refuse.
export function throughTransport(send: typeof fetch): typeof fetch {
  return fetchOf(async ({ url, method, headers, body, signal }) => {
    const answer = await send(url, {
      ...(method === undefined ? {} : { method }),
      ...(headers === undefined ? {} : { headers }),
      ...(body === undefined ? {} : { body: body as RequestInit["body"] & object }),
      ...(signal === undefined ? {} : { signal }),
    });
    return {
      status: answer.status,
      headers: Object.fromEntries(answer.headers),
      body: new Uint8Array(await answer.arrayBuffer()),
      url: answer.url || url,
    };
  });
}

const headersOf = (headers: Headers): Record<string, string> =>
  Object.fromEntries([...headers.entries()].map(([name, value]) => [name.toLowerCase(), value]));

function requestBody(body: RequestInit["body"]): { body?: string } {
  if (body === undefined || body === null) return {};
  if (typeof body === "string") return { body };
  return { body: body instanceof Uint8Array ? `[binary ${body.byteLength} bytes]` : "[form data]" };
}

export function recordingFetch(base: typeof fetch): {
  readonly fetch: typeof fetch;
  readonly exchanges: RecordedExchange[];
} {
  const exchanges: RecordedExchange[] = [];
  const recording: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const answer = await base(input, init);
    const text = await answer.clone().text();
    exchanges.push({
      request: {
        method: init?.method ?? "GET",
        url,
        headers: headersOf(new Headers(init?.headers)),
        ...requestBody(init?.body),
      },
      response: {
        status: answer.status,
        headers: headersOf(answer.headers),
        ...(text === "" ? {} : { body: text }),
      },
    });
    return answer;
  };
  return { fetch: recording, exchanges };
}

export interface RunOptions {
  readonly conformance: ProviderConformance;
  readonly phase: 1 | 2;
  readonly fetch: typeof fetch;
  readonly clock: Clock;
  readonly account: AccountAccess;
  readonly badAccount: AccountAccess;
  readonly visibility: "private" | "public";
  readonly state: Map<string, string>;
  readonly confirmSeen: (what: string) => Promise<void>;
  /** Called after every scenario, one that threw included, with the exchanges recorded so far. */
  readonly afterScenario?: (exchanges: readonly RecordedExchange[]) => void;
}

function contextOf(options: RunOptions, send: typeof fetch): ScenarioContext {
  const { conformance, clock } = options;
  return {
    adapter: conformance.adapter,
    context: { fetch: send, now: () => clock.now() },
    account: options.account,
    badAccount: options.badAccount,
    settings: conformance.settings(options.visibility),
    state: options.state,
    elapse: (milliseconds) => clock.elapse(milliseconds),
    confirmSeen: options.confirmSeen,
  };
}

/** The provider's own pre-write check; its requests are not part of any recording. */
export async function verifyBeforeWrite(options: RunOptions): Promise<string | undefined> {
  return options.conformance.verify?.(contextOf(options, options.fetch));
}

export async function runScenarios(options: RunOptions): Promise<RecordedExchange[]> {
  const { conformance } = options;
  const recorded = recordingFetch(options.fetch);
  const scenario = contextOf(options, recorded.fetch);
  for (const one of conformance.scenarios.filter((entry) => entry.phase === options.phase)) {
    try {
      await one.run(scenario);
    } catch (error) {
      throw new Error(
        `scenario ${one.id} failed: ${error instanceof Error ? error.message : String(error)}`,
        {
          cause: error,
        },
      );
    } finally {
      options.afterScenario?.(recorded.exchanges);
    }
  }
  return recorded.exchanges;
}

const START = new Date("2026-11-28T00:00:00Z");

export function simulatedClock(): Clock {
  let offset = 0;
  return {
    now: () => new Date(START.getTime() + offset),
    elapse: (milliseconds) => {
      offset += milliseconds;
    },
  };
}

// Runs both phases of the scenarios against a fresh simulator and returns the exchanges it answered.
export async function simulatorExchanges(
  conformance: ProviderConformance,
  onto: (simulatorUrl: string) => typeof fetch,
): Promise<RecordedExchange[]> {
  const clock = simulatedClock();
  const handle = await conformance.startSimulator(clock);
  try {
    const state = new Map<string, string>();
    const options = {
      conformance,
      fetch: throughTransport(onto(handle.url)),
      clock,
      account: handle.account,
      badAccount: handle.badAccount,
      visibility: "private" as const,
      state,
      confirmSeen: async () => undefined,
    };
    return [
      ...(await runScenarios({ ...options, phase: 1 })),
      ...(await runScenarios({ ...options, phase: 2 })),
    ];
  } finally {
    await handle.close();
  }
}

export async function recordedAnswerProblems(
  conformance: ProviderConformance,
  recordingText: string,
  onto: (simulatorUrl: string) => typeof fetch,
): Promise<string[]> {
  const { exchanges } = loadRecordedAnswers(recordingText);
  return compareExchanges(exchanges, await simulatorExchanges(conformance, onto));
}
