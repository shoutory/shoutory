import { vi } from "vitest";
import { type Api, json, refusal, stubApi } from "./app";

// The AI key and server routes of one workspace and one organization, kept in memory, with the step-up the writes ask for.

export interface StubKey {
  id: string;
  provider: string;
  server_id: string | null;
  label: string;
  last4: string | null;
  created_at: string;
  updated_at: string;
  workspace_ids?: string[];
  added_by: string | null;
}
export interface StubServer {
  id: string;
  base_url: string;
  keys?: { id: string; workspace_id: string | null; label: string }[];
}
export interface AiCall {
  method: string;
  path: string;
  body: unknown;
}

export const aiKey = (change: Partial<StubKey> = {}): StubKey => ({
  id: "key-1",
  provider: "openai",
  server_id: null,
  label: "Main key",
  last4: "ey-1",
  created_at: "2026-12-01T10:00:00.000Z",
  updated_at: "2026-12-01T10:00:00.000Z",
  added_by: "Key Adder",
  ...change,
});

export const LOCAL = { id: "server-1", base_url: "http://ollama.example.test:11434/v1" };

export interface AiSetup {
  api?: Api;
  keys?: StubKey[];
  organizationProviders?: string[];
  servers?: StubServer[];
  canAdd?: boolean;
  /** Replaces the answer of every read. */
  read?: () => Response;
  /** The answer of a key test. */
  test?: () => Response | Promise<Response>;
  /** Replaces the answer of one write, given as `METHOD path-suffix`. */
  writes?: Record<string, () => Response | Promise<Response>>;
}

const noContent = () => new Response(null, { status: 204 });
/** A workspace that has saved nothing about AI yet. */
export const UNSET_USAGE = {
  ai_enabled: true,
  daily_credit_cap: 5_000_000,
  used_credits: 0,
  by_feature: {},
  day: "2026-12-30",
  zone: "Africa/Cairo",
  provider: null,
  server_id: null,
  base_url: null,
  model: null,
  providers: [],
};

// The usage section sits beside the keys and has tests of its own: its read is answered apart and not counted.
const AI_PATH = /^\/api\/v1\/(?:workspaces|organizations)\/[^/]+\/ai\/(?!usage$)(.*)$/;
const besideUsage = (other: typeof fetch) => (path: string, init?: RequestInit) =>
  path.endsWith("/ai/usage") ? Promise.resolve(json({ data: UNSET_USAGE })) : other(path, init);

function reading(setup: Required<Pick<AiSetup, "keys" | "servers">> & AiSetup, path: string): Response {
  if (path.includes("/organizations/")) {
    if (path.endsWith("/servers")) {
      return json({ data: { can_add: setup.canAdd ?? true, servers: setup.servers } });
    }
    return json({ data: { keys: setup.keys.map((key) => ({ workspace_ids: [], ...key })) } });
  }
  const servers = setup.servers.map(({ id, base_url }) => ({ id, base_url }));
  return json({
    data: { keys: setup.keys, organization_providers: setup.organizationProviders ?? [], servers },
  });
}

function writing(
  state: { keys: StubKey[]; servers: StubServer[] },
  method: string,
  rest: string,
  body: unknown,
): Response {
  const [area, id, sub, workspace] = rest.split("/");
  const sent = (body ?? {}) as Record<string, string>;
  if (area === "servers") {
    if (method === "DELETE") {
      state.servers = state.servers.filter((server) => server.id !== id);
      return json({ data: { revoked_key_ids: [] } });
    }
    state.servers = [...state.servers, { id: "server-new", base_url: sent.base_url ?? "", keys: [] }];
    return json({ data: { id: "server-new" } }, 201);
  }
  if (sub === "workspaces") {
    state.keys = state.keys.map((key) => {
      if (key.id !== id) return key;
      const others = (key.workspace_ids ?? []).filter((one) => one !== workspace);
      return { ...key, workspace_ids: method === "PUT" ? [...others, workspace ?? ""] : others };
    });
    return noContent();
  }
  if (method === "POST") {
    const added = aiKey({
      id: "key-new",
      provider: sent.provider ?? "",
      server_id: sent.server_id ?? null,
      label: sent.label ?? "",
      last4: (sent.key ?? "").slice(-4),
      created_at: "2026-12-30T10:00:00.000Z",
    });
    state.keys = [...state.keys, added];
    return json({ data: { id: added.id } }, 201);
  }
  if (method === "DELETE") state.keys = state.keys.filter((key) => key.id !== id);
  return noContent();
}

export function stubAi(setup: AiSetup = {}) {
  const state = { keys: setup.keys ?? [], servers: setup.servers ?? [] };
  const calls: AiCall[] = [];
  let verified = false;
  stubApi({
    verifyPassword: () => {
      verified = true;
      return json({ status: true });
    },
    ...setup.api,
  });
  const inner = besideUsage(globalThis.fetch);
  const answer = (path: string, init?: RequestInit): Response | Promise<Response> => {
    const { pathname } = new URL(path, "http://same-origin.invalid");
    const rest = AI_PATH.exec(pathname)?.[1];
    if (rest === undefined) return inner(path, init);
    const method = init?.method ?? "GET";
    const body = init?.body ? (JSON.parse(String(init.body)) as unknown) : undefined;
    calls.push({ method, path, body });
    if (method === "GET") return setup.read?.() ?? reading({ ...setup, ...state }, pathname);
    if (rest === "keys/test") return (setup.test ?? (() => json({ data: { verdict: "ok" } })))();
    const own = setup.writes?.[`${method} ${rest}`];
    if (own) return own();
    if (!verified) return refusal("step_up_required", 403, { method: "password" });
    return writing(state, method, rest, body);
  };
  const fetchStub = vi.fn((path: string, init?: RequestInit) => Promise.resolve(answer(path, init)));
  vi.stubGlobal("fetch", fetchStub);
  return { calls, fetchStub, writes: () => calls.filter((call) => call.method !== "GET") };
}
