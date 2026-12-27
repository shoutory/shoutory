// The spec's side of `mcp-client.ts`: starts the client's process, passes each request to authorize to the person in
// the browser, and hands back what the server answered.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { simulators } from "../fixtures/simulators";
import { AGENT_CALLBACK, AGENT_CLIENT_ID } from "../fixtures/simulators-plan";
import { APP_ORIGIN } from "./stack";

const CLIENT = fileURLToPath(new URL("mcp-client.ts", import.meta.url));

/** Answers the app's consent screen at this address, allowing or denying. */
export type Person = (url: string) => Promise<void>;

interface Answer<T> {
  readonly value?: T;
  readonly error?: string;
  /** The `WWW-Authenticate` of every call the server refused for a missing scope on the way. */
  readonly challenges: readonly string[];
  /** How many times the client asked the person to authorize while this was answered. */
  readonly asked: number;
}

export interface ToolAnswer {
  readonly structuredContent?: Record<string, unknown>;
  readonly isError?: boolean;
  readonly content: ReadonlyArray<{ type: string; text?: string }>;
}

interface Line {
  readonly id?: number;
  readonly authorize?: string;
  readonly value?: unknown;
  readonly error?: string;
  readonly challenges?: string[];
}

export interface Agent {
  connect(person: Person): Promise<Answer<null>>;
  tools(person: Person): Promise<Answer<{ tools: ReadonlyArray<{ name: string }> }>>;
  call(
    tool: string,
    args: Record<string, unknown>,
    person: Person,
    loseAnswer?: boolean,
  ): Promise<Answer<ToolAnswer>>;
  stop(): void;
}

function answerOf<T>(line: Line, asked: number): Answer<T> {
  const answer = { challenges: line.challenges ?? [], asked };
  return line.error ? { ...answer, error: line.error } : { ...answer, value: line.value as T };
}

export function startAgent(): Agent {
  const child = spawn(process.execPath, [CLIENT, APP_ORIGIN, AGENT_CLIENT_ID, AGENT_CALLBACK], {
    env: { ...process.env, NODE_EXTRA_CA_CERTS: simulators().caPath },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let sent = 0;

  // One command at a time, so every line until its answer belongs to it.
  async function send<T>(command: Record<string, unknown>, person: Person): Promise<Answer<T>> {
    const id = ++sent;
    let asked = 0;
    child.stdin.write(`${JSON.stringify({ id, ...command })}\n`);
    for (;;) {
      const next = await lines.next();
      if (next.done) throw new Error("the agent's client ended");
      const line = JSON.parse(next.value) as Line;
      if (line.authorize) {
        asked += 1;
        await person(line.authorize);
      } else if (line.id === id) {
        return answerOf<T>(line, asked);
      }
    }
  }

  return {
    connect: (person) => send({ op: "connect" }, person),
    tools: (person) => send({ op: "list" }, person),
    call: (tool, args, person, loseAnswer) => send({ op: "call", tool, args, loseAnswer }, person),
    stop: () => {
      child.stdin.end();
    },
  };
}
