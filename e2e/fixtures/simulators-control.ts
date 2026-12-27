// Runs inside the simulators container, bundled with the rest. A test arms a fault, holds a read, writes in a chat,
// moves the simulators' clock or reads what they stored, over plain HTTP, and the answer needs the run's token, which
// only this container is given. No imports from the repository, so Node can load this file as it is.
import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

const OPERATIONS = new Set(["commit", "readBack", "delete", "edit", "upload", "poll"]);
const MAX_BODY_BYTES = 16_384;

interface Provider {
  arm(operation: never, fault: never): void;
  effects(): number;
  stored(): readonly unknown[];
  channels?(): Readonly<Record<string, string>>;
  readonly requests: readonly unknown[];
  requestsSeen(): number;
  readonly issued?: readonly string[];
}

interface Rule {
  readonly host: string;
  readonly method: string;
  readonly path: string;
  /** How many matching requests go through before one is held. */
  readonly skip?: number;
}

export interface Gate {
  /** Holds every request that matches the rule until `hold(null)`; one rule at a time. */
  hold(rule: Rule | null): void;
  pass(host: string, method: string, path: string): Promise<void>;
  /** How many requests to these hosts are held now. A held request has not reached its simulator, which counts none. */
  held(hosts: readonly string[]): number;
}

export function createGate(): Gate {
  let rule: Rule | null = null;
  let waiting: Promise<void> = Promise.resolve();
  let release: () => void = () => undefined;
  let passing = 0;
  const count = new Map<string, number>();
  const add = (host: string, by: number) => count.set(host, (count.get(host) ?? 0) + by);
  return {
    held: (hosts) => hosts.reduce((sum, host) => sum + (count.get(host) ?? 0), 0),
    hold(next) {
      release();
      rule = next;
      passing = next?.skip ?? 0;
      if (next) {
        waiting = new Promise<void>((resolve) => {
          release = resolve;
        });
      }
    },
    pass(host, method, path) {
      const held = rule && host === rule.host && method === rule.method && path.startsWith(rule.path);
      if (!held) return Promise.resolve();
      if (passing > 0) {
        passing -= 1;
        return Promise.resolve();
      }
      add(host, 1);
      return waiting.then(() => {
        add(host, -1);
      });
    },
  };
}

export interface World {
  readonly providers: Readonly<Record<string, Provider>>;
  say(chat: unknown, text: string): void;
  advance(ms: number): void;
  readonly gate: Gate;
  /** The webhook receiver: the secrets it takes and the events it handled. */
  readonly receiver?: { trust(secret: string): void; events(): readonly unknown[] };
  /** The host names each provider answers for. */
  readonly hosts?: Readonly<Record<string, readonly string[]>>;
}

type Body = Record<string, unknown>;
class Refused extends Error {}

function digest(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

function provider(world: World, name: unknown): Provider {
  const found = typeof name === "string" ? world.providers[name] : undefined;
  if (!found) throw new Refused("unknown provider");
  return found;
}

function faultOf(value: unknown): unknown {
  const fault = value as { kind?: unknown; status?: unknown } | null;
  const kinds = ["respond", "hang", "truncate"];
  if (!fault || typeof fault.kind !== "string" || !kinds.includes(fault.kind))
    throw new Refused("unknown fault");
  if (fault.kind === "respond" && typeof fault.status !== "number")
    throw new Refused("a respond fault needs a status");
  return fault;
}

function ruleOf(value: unknown): Rule | null {
  if (value === null) return null;
  const rule = value as Partial<Rule>;
  if (typeof rule.host !== "string" || typeof rule.method !== "string" || typeof rule.path !== "string") {
    throw new Refused("a hold needs a host, a method and a path");
  }
  const skip = typeof rule.skip === "number" ? rule.skip : undefined;
  return { host: rule.host, method: rule.method, path: rule.path, ...(skip === undefined ? {} : { skip }) };
}

function stateOf(world: World): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(world.providers).map(([name, one]) => [
      name,
      {
        effects: one.effects(),
        stored: one.stored(),
        channels: one.channels?.(),
        requests: one.requests.length,
        requestsSeen: one.requestsSeen(),
        held: world.gate.held(world.hosts?.[name] ?? []),
        issued: one.issued ?? [],
      },
    ]),
  );
}

function act(world: World, body: Body): unknown {
  switch (body.do) {
    case "arm": {
      const operation = String(body.operation);
      if (!OPERATIONS.has(operation)) throw new Refused("unknown operation");
      provider(world, body.provider).arm(operation as never, faultOf(body.fault) as never);
      return {};
    }
    case "say":
      if (typeof body.text !== "string") throw new Refused("a word needs text");
      world.say(body.chat, body.text);
      return {};
    case "clock":
      if (typeof body.advanceMs !== "number" || !(body.advanceMs >= 0))
        throw new Refused("a clock needs a step");
      world.advance(body.advanceMs);
      return {};
    case "hold":
      world.gate.hold(ruleOf(body.rule ?? null));
      return {};
    case "trust":
      if (typeof body.secret !== "string") throw new Refused("a secret is needed");
      world.receiver?.trust(body.secret);
      return {};
    case "events":
      return { events: world.receiver?.events() ?? [] };
    case "state":
      return stateOf(world);
    default:
      throw new Refused("unknown call");
  }
}

async function readJson(request: IncomingMessage): Promise<Body> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new Refused("too large");
    chunks.push(chunk as Buffer);
  }
  try {
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Body;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  throw new Refused("not a JSON object");
}

export function controlHandler(token: string, world: World) {
  const wanted = digest(token);
  return async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const given = String(request.headers["x-control-token"] ?? "");
    if (!timingSafeEqual(digest(given), wanted)) {
      response.writeHead(401).end();
      return;
    }
    try {
      const answer = act(world, await readJson(request));
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(answer));
    } catch (error) {
      if (!(error instanceof Refused)) throw error;
      response
        .writeHead(400, { "content-type": "application/json" })
        .end(JSON.stringify({ error: error.message }));
    }
  };
}
