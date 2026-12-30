import { randomUUID } from "node:crypto";
import type { EgressRequest, EgressResponse } from "@shoutory/provider-sdk/egress";
import { createOperatorPolicy } from "@shoutory/provider-sdk/egress/policy";
import { expect } from "vitest";
import { ask, dataOf, orgAi, workspaceAi } from "./ai-world.js";
import { type McpWorld, startMcpWorld } from "./mcp-world.js";
import { postsPath, send, type User, variantOf } from "./public-posts-world.js";
import {
  addOrganizationMember,
  addWorkspaceMember,
  seedChannel,
  seedWorkspace,
  signedUser,
  unique,
} from "./tenancy.js";

// The writing assistant over a provider of the test's own: no request leaves the process.
export const KEY = "ai-key-canary-0071";
export const BYTE_NETWORK = "fixture_bytes";
export const SHORT_NETWORK = "fixture_short";
export const LONG_NETWORK = "fixture_long";
/** A network that states no length. */
export const BARE_NETWORK = "fixture_bare";

export interface Asked {
  readonly system: string;
  readonly user: string;
}

interface Reply {
  status: number;
  text: string;
  finish: string;
}

const bytes = (body: unknown) => new TextEncoder().encode(JSON.stringify(body));

export function fakeProvider() {
  const asked: Asked[] = [];
  const listed: string[] = [];
  const reply: Reply = { status: 200, text: "a suggestion", finish: "stop" };
  let held: Promise<void> | undefined;
  const answer = () =>
    reply.status === 200
      ? {
          id: "chatcmpl-1",
          object: "chat.completion",
          created: 1,
          model: "model-a",
          choices: [
            { index: 0, message: { role: "assistant", content: reply.text }, finish_reason: reply.finish },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }
      : { error: { message: "refused" } };
  const egress = async (request: EgressRequest): Promise<EgressResponse> => {
    if (request.method === "GET") listed.push(request.url);
    else {
      const sent = JSON.parse(Buffer.from(request.body ?? "").toString());
      const [system, user] = sent.messages as { content: string }[];
      asked.push({ system: system?.content ?? "", user: user?.content ?? "" });
    }
    // A request that is given up ends like a real one: what the caller aborts, it no longer hears.
    const givenUp = new Promise<never>((_resolve, reject) => {
      request.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    });
    await Promise.race([held, givenUp]);
    return {
      status: reply.status,
      headers: { "content-type": "application/json" },
      body: bytes(answer()),
      url: request.url,
    };
  };
  return {
    asked,
    listed,
    reply,
    egress,
    /** Keeps every answer back until the returned function is called. */
    hold(): () => void {
      const { promise, resolve } = Promise.withResolvers<void>();
      held = promise;
      return () => {
        held = undefined;
        resolve();
      };
    },
    reset(): void {
      Object.assign(reply, { status: 200, text: "a suggestion", finish: "stop" });
    },
  };
}

export type FakeProvider = ReturnType<typeof fakeProvider>;

export interface WritingWorld extends McpWorld {
  readonly provider: FakeProvider;
  readonly server: string;
}

export async function startWritingWorld(): Promise<WritingWorld> {
  const provider = fakeProvider();
  const ai = {
    egress: provider.egress,
    operator: createOperatorPolicy({ allowCidrs: [] }),
    localServers: [],
  };
  // A second network that counts bytes, so an Arabic text takes twice the room of an English one.
  const holding = (value: number) => ({
    textLength: { value, source: "https://docs.fixture.example/limits", checked: "2026-11-21" },
  });
  const moreNetworks = {
    [BYTE_NETWORK]: { counting: { unit: "bytes" }, limits: holding(600) },
    // One on each side of the length that parts the two styles of a fitted post.
    [SHORT_NETWORK]: { counting: { unit: "graphemes" }, limits: holding(300) },
    [LONG_NETWORK]: { counting: { unit: "graphemes" }, limits: holding(4096) },
    // Said outright, since a network added here starts from the first one's limits.
    [BARE_NETWORK]: { counting: { unit: "graphemes" }, limits: { textLength: undefined } },
  };
  const w = await startMcpWorld({ ai, moreNetworks });
  const added = await ask(w, w.owner, "POST", `${orgAi(w.org)}/servers`, {
    base_url: "https://llm.example.test/v1",
  });
  expect(added.status).toBe(201);
  return { ...w, provider, server: (await dataOf(added)).id as string };
}

export const flagOn = (w: WritingWorld, workspace: string) =>
  w.fx.admin((client) =>
    client.query(
      `INSERT INTO app.feature_flag_overrides (flag_key, scope, scope_id, "on")
       VALUES ('ai-writing', 'workspace', $1, true)`,
      [workspace],
    ),
  );

const chooseModel = async (w: WritingWorld, workspace: string) => {
  const chosen = { provider: "openai_compatible", server_id: w.server, model: "model-a" };
  expect((await ask(w, w.owner, "PUT", `${workspaceAi(workspace)}/provider`, chosen)).status).toBe(204);
};

export interface Desk {
  readonly ws: string;
  readonly channel: string;
  readonly post: string;
  readonly admin: User;
  readonly editor: User;
  /** The workspace's own key, or the organization's that serves it. */
  readonly key: string;
}

/** A workspace of its own with a key, a model, a channel and a draft, so no test meets another's limit or claim. */
export async function freshDesk(w: WritingWorld, o: { flag?: boolean; orgKey?: string } = {}): Promise<Desk> {
  const ws = await seedWorkspace(w.fx, w.org);
  await addWorkspaceMember(w.fx, ws, w.owner.id, "owner");
  const [admin, editor] = await Promise.all(
    (["admin", "editor"] as const).map(async (role) => {
      const person = await signedUser(w.fx, `writing-${role}`);
      await addOrganizationMember(w.fx, w.org, person.id, "member");
      await addWorkspaceMember(w.fx, ws, person.id, role);
      return person;
    }),
  );
  let key = o.orgKey;
  if (key === undefined) {
    const body = { provider: "openai_compatible", server_id: w.server, label: "desk", key: KEY };
    const saved = await ask(w, w.owner, "POST", `${workspaceAi(ws)}/keys`, body);
    expect(saved.status).toBe(201);
    key = (await dataOf(saved)).id as string;
  } else {
    const served = await ask(w, w.owner, "PUT", `${orgAi(w.org)}/keys/${key}/workspaces/${ws}`);
    expect(served.status).toBe(204);
  }
  await chooseModel(w, ws);
  if (o.flag !== false) await flagOn(w, ws);
  const channel = await seedChannel(w.fx, ws, "connected", unique("writing"), "fixture_oauth");
  const made = await send(w, "POST", postsPath(ws), {
    headers: { cookie: w.owner.cookie, "idempotency-key": randomUUID() },
    body: { draft: { variants: [variantOf(channel)] } },
  });
  expect(made.status).toBe(201);
  const post = (await dataOf(made)).id as string;
  return { ws, channel, post, admin: admin as User, editor: editor as User, key };
}

export const writing = (workspace: string) => `${workspaceAi(workspace)}/writing`;

export const runBody = (desk: Desk, over: Record<string, unknown> = {}) => ({
  request_id: randomUUID(),
  channel_ids: [desk.channel],
  action: "rewrite",
  text: "a post of the person",
  // More than any request of these tests reserves: a test about the price names its own.
  max_cost: 1_000_000_000,
  ...over,
});

export const estimateBody = (desk: Desk) => {
  const { channel_ids, text } = runBody(desk);
  return { channel_ids, text };
};

export const run = (w: WritingWorld, desk: Desk, body: object = runBody(desk), who = desk.editor) =>
  ask(w, who, "POST", `${writing(desk.ws)}/run`, body);

export const estimate = (w: WritingWorld, desk: Desk, who = desk.editor, body: object = estimateBody(desk)) =>
  ask(w, who, "POST", `${writing(desk.ws)}/estimate`, body);

export const reasonOf = async (answer: Response) =>
  ((await answer.clone().json()) as { error?: { details?: { reason?: string } } }).error?.details?.reason;

export const callsOf = (w: WritingWorld, workspace: string) =>
  w.fx.admin(async (client) => {
    const found = await client.query(
      `SELECT id, state, reserved_credits::int AS reserved FROM app.ai_calls
       WHERE workspace_id = $1 ORDER BY created_at, id`,
      [workspace],
    );
    return found.rows as { id: string; state: string; reserved: number }[];
  });

export const claimsOf = (w: WritingWorld, workspace: string) =>
  w.fx.admin(async (client) => {
    const found = await client.query(
      `SELECT id, ai_call_id, client_request_id, output, accepted, accepted_by FROM app.ai_generations
       WHERE workspace_id = $1 ORDER BY created_at, id`,
      [workspace],
    );
    return found.rows as {
      id: string;
      ai_call_id: string;
      client_request_id: string;
      output: string | null;
      accepted: boolean;
      accepted_by: string | null;
    }[];
  });
