import type { Scope } from "@shoutory/core/authz/scopes";
import { issue, MCP, type OAuthWorld, seedClient } from "./oauth-world.js";
import { type Minted, mintKey, plantPost, startWorld, type User, type World } from "./public-posts-world.js";
import {
  addOrganizationMember,
  addWorkspaceMember,
  seedChannel,
  seedWorkspace,
  signedUser,
} from "./tenancy.js";

// The world of the MCP tests: two workspaces of one organization (the Owner is in both, the Editor and the Viewer in
// the first), a foreign organization, a channel in each workspace, and helpers that speak the 2026-07-28 envelope.
export interface McpWorld extends World, OAuthWorld {
  channelB: string;
  admin: User;
}

export async function startMcpWorld(o: Parameters<typeof startWorld>[0] = {}): Promise<McpWorld> {
  const w = await startWorld(o);
  const wsB = await seedWorkspace(w.fx, w.org);
  await addWorkspaceMember(w.fx, wsB, w.owner.id, "owner");
  const viewer = await signedUser(w.fx, "mcp-viewer");
  await addWorkspaceMember(w.fx, w.ws, viewer.id, "viewer");
  // An Admin can mint keys of their own, which an Editor cannot: the creator whose access the keys follow.
  const admin = await signedUser(w.fx, "mcp-admin");
  await addOrganizationMember(w.fx, w.org, admin.id, "member");
  await addWorkspaceMember(w.fx, w.ws, admin.id, "admin");
  const channelB = await seedChannel(w.fx, wsB, "connected", "mcp-c3", "fixture_oauth");
  return { ...w, wsA: w.ws, wsB, viewer, admin, channelB };
}

export const MCP_URL = "https://app.example.test/mcp";
const VERSION = "2026-07-28";
const envelope = {
  "io.modelcontextprotocol/protocolVersion": VERSION,
  "io.modelcontextprotocol/clientInfo": { name: "mcp-test", version: "1.0.0" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

export const TOOLS = [
  "list_channels",
  "create_draft",
  "schedule_post",
  "get_post_status",
  "list_posts",
  "validate_post",
  "resume_post_parts",
  "update_post",
  "unschedule_post",
  "find_media",
  "search",
  "fetch",
  "create_upload_link",
  "create_posts",
  "get_workspace_context",
  "decide_approval",
  "list_webhooks",
  "save_webhook",
  "delete_webhook",
  "test_webhook",
] as const;
export type ToolName = (typeof TOOLS)[number];

// The scope each tool checks for itself; there is no scope of the endpoint.
export const SCOPE_OF: Record<ToolName, Scope> = {
  list_channels: "channels:read",
  create_draft: "drafts:create",
  schedule_post: "posts:schedule",
  get_post_status: "posts:read",
  list_posts: "posts:read",
  validate_post: "posts:read",
  resume_post_parts: "posts:schedule",
  update_post: "drafts:create",
  unschedule_post: "posts:schedule",
  find_media: "media:read" as Scope,
  search: "posts:read",
  fetch: "posts:read",
  create_upload_link: "drafts:create",
  create_posts: "drafts:create",
  get_workspace_context: "posts:read",
  decide_approval: "approvals:decide",
  list_webhooks: "webhooks:manage",
  save_webhook: "webhooks:manage",
  delete_webhook: "webhooks:manage",
  test_webhook: "webhooks:manage",
};
// The tools that name no workspace: the two OpenAI shapes.
export const WORKSPACELESS: readonly ToolName[] = ["search", "fetch"];

export const UNKNOWN_ID = "0190a000-0000-7000-8000-00000000dead";
export const idemKey = (label: string): string => `mcp-${label}-${crypto.randomUUID()}`;

// A call of every tool at the workspace named, shaped as its REST route's body.
export const argsFor = (tool: ToolName, workspace: string, channel: string): Record<string, unknown> => {
  const ws = { workspace_id: workspace };
  const key = { idempotency_key: idemKey(tool) };
  const text = "mcp test text";
  const table: Record<ToolName, Record<string, unknown>> = {
    list_channels: ws,
    create_draft: { ...ws, ...key, channel_ids: [channel], text },
    schedule_post: { ...ws, ...key, post_id: UNKNOWN_ID, at: "2099-01-05T09:00:00" },
    get_post_status: { ...ws, post_id: UNKNOWN_ID },
    list_posts: ws,
    validate_post: { ...ws, channel_ids: [channel], text },
    resume_post_parts: { ...ws, ...key, post_id: UNKNOWN_ID, channel_id: channel },
    update_post: { ...ws, ...key, post_id: UNKNOWN_ID, version_id: UNKNOWN_ID, text },
    unschedule_post: { ...ws, ...key, post_id: UNKNOWN_ID },
    find_media: ws,
    search: { query: "mcp test text" },
    fetch: { id: UNKNOWN_ID },
    create_upload_link: { ...ws, filename: "a.png", content_type: "image/png", size_bytes: 10 },
    create_posts: { ...ws, ...key, rows: [{ channel_ids: [channel], text, at: "2099-01-05T09:00:00" }] },
    get_workspace_context: ws,
    decide_approval: { ...ws, ...key, request_id: UNKNOWN_ID, decision: "approve" },
    list_webhooks: ws,
    save_webhook: { ...ws, ...key, url: "https://hooks.example.test/in", event_types: ["post.created"] },
    delete_webhook: { ...ws, ...key, webhook_id: UNKNOWN_ID, version: 1 },
    test_webhook: { ...ws, webhook_id: UNKNOWN_ID },
  };
  return table[tool];
};

let peerNo = 0;
export interface RpcOptions {
  auth?: string;
  headers?: Record<string, string>;
  url?: string;
  raw?: string;
  method?: string;
  peer?: string;
}
export const rpc = (
  w: McpWorld,
  method: string,
  params: Record<string, unknown>,
  o: RpcOptions = {},
): Promise<Response> => {
  const name = typeof params.name === "string" ? params.name : undefined;
  const body =
    o.raw ?? JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: envelope } });
  return Promise.resolve(
    w.fx.app.request(
      o.url ?? MCP_URL,
      {
        method: o.method ?? "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": VERSION,
          "mcp-method": method,
          ...(name === undefined ? {} : { "mcp-name": name }),
          ...(o.auth === undefined ? {} : { authorization: `Bearer ${o.auth}` }),
          ...o.headers,
        },
        ...(o.method === "GET" || o.method === "DELETE" ? {} : { body }),
      },
      { incoming: { socket: { remoteAddress: o.peer ?? `198.51.100.${(++peerNo % 250) + 1}` } } },
    ),
  );
};

// One row of a list answer: the fields the tests read, all optional because a tool that is not built answers none.
export interface Item {
  id?: string;
  title?: string;
  url?: string;
  state?: string;
  outcome?: string;
  reason?: string;
  index?: number;
  post_id?: string;
  deduplicated?: boolean;
  warnings?: unknown;
  reconnect_link?: string;
  file_name?: string;
  fix_hint?: string;
}
export interface ToolError {
  code?: string;
  message?: string;
  next_step?: string;
  retry_after_seconds?: number;
}
export interface Data {
  post_id?: string;
  media_id?: string;
  upload_url?: string;
  expires_at?: string;
  method?: string;
  outcome?: string;
  version_id?: string;
  due_tz?: string;
  daily_post_cap?: number;
  posts_left_today?: number;
  daily_cap_resets_at?: string;
  warnings?: unknown;
  next_step?: string;
  count?: number;
  deduplicated?: boolean;
  partial?: boolean;
  text?: string;
  id?: string;
  title?: string;
  url?: string;
  metadata?: { status?: unknown; channels?: unknown };
  channels?: Item[];
  workspaces?: Item[];
  connect_links?: { url: string }[];
  posts?: Item[];
  results?: Item[];
  rows?: Item[];
  items?: Item[];
  error?: ToolError;
}
export interface Called {
  status: number;
  challenge: string | null;
  isError: boolean;
  data: Data | undefined;
  text: string | undefined;
  error: ToolError | undefined;
  body: string;
}
interface Envelope {
  result?: { isError?: boolean; structuredContent?: Data; content?: { type: string; text?: string }[] };
  error?: ToolError;
}
export async function read(answer: Response): Promise<Called> {
  const body = await answer.text();
  let json: Envelope | undefined;
  try {
    json = JSON.parse(body) as Envelope;
  } catch {
    json = undefined;
  }
  const result = json?.result;
  const data = result?.structuredContent;
  const text = result?.content?.find((part) => part.type === "text")?.text;
  // A refusal states its error in the text block, with or without structured content beside it.
  const said =
    result?.isError && text?.startsWith("{") ? (JSON.parse(text) as { error?: ToolError }) : undefined;
  return {
    status: answer.status,
    challenge: answer.headers.get("www-authenticate"),
    isError: result?.isError === true,
    data,
    text,
    error: said?.error ?? data?.error ?? json?.error,
    body,
  };
}
export const call = async (
  w: McpWorld,
  auth: string | undefined,
  name: string,
  args: Record<string, unknown>,
  o: RpcOptions = {},
): Promise<Called> =>
  read(
    await rpc(w, "tools/call", { name, arguments: args }, { ...(auth === undefined ? {} : { auth }), ...o }),
  );

/**
 * Runs `work` while nothing can read or write the table, as a store that stopped answering would look. The lock is
 * dropped after three seconds at the latest, so a call with no deadline of its own ends the wait with "no answer".
 */
export const whileLocked = <T>(
  w: McpWorld,
  table: string,
  work: () => Promise<T>,
): Promise<T | "no answer"> =>
  w.fx.admin(async (client) => {
    await client.query("BEGIN");
    await client.query(`LOCK TABLE app.${table} IN ACCESS EXCLUSIVE MODE`);
    let timer: NodeJS.Timeout | undefined;
    const gaveUp = new Promise<"no answer">((resolve) => {
      timer = setTimeout(() => resolve("no answer"), 3000);
    });
    try {
      return await Promise.race([work(), gaveUp]);
    } finally {
      clearTimeout(timer);
      await client.query("ROLLBACK");
    }
  });

// A post of the Editor that waits for the Owner's decision under an approval policy of the workspace.
export async function waitingRequest(w: McpWorld): Promise<string> {
  const planted = await plantPost(w, "scheduled");
  return w.fx.admin(async (c) => {
    let policy = (
      await c.query("SELECT id FROM app.approval_policies WHERE workspace_id = $1 AND active", [w.ws])
    ).rows[0]?.id as string | undefined;
    if (policy === undefined) {
      policy = (
        await c.query("INSERT INTO app.approval_policies (workspace_id) VALUES ($1) RETURNING id", [w.ws])
      ).rows[0].id as string;
      const step = (
        await c.query(
          `INSERT INTO app.approval_policy_steps (workspace_id, policy_id, step_no, kind, min_approvals)
           VALUES ($1, $2, 1, 'members', 1) RETURNING id`,
          [w.ws, policy],
        )
      ).rows[0].id as string;
      await c.query(
        "INSERT INTO app.approval_step_approvers (workspace_id, step_id, user_id) VALUES ($1, $2, $3)",
        [w.ws, step, w.owner.id],
      );
    }
    await c.query("UPDATE app.post_variants SET schedule_state = 'needs_approval' WHERE id = $1", [
      planted.variant,
    ]);
    await c.query("UPDATE app.posts SET status = 'in_review' WHERE id = $1", [planted.post]);
    const print = (
      await c.query("SELECT app.approval_fingerprint_for($1, $2, 'publish', NULL) AS fp", [
        w.ws,
        planted.variant,
      ])
    ).rows[0].fp as string;
    return (
      await c.query(
        `INSERT INTO app.approval_requests (workspace_id, post_id, version_id, kind, policy_id, policy_version,
           step_plan, variant_fingerprints, requested_by)
         VALUES ($1, $2, $3, 'publish', $4, 1,
           jsonb_build_array(jsonb_build_object('step_no', 1, 'kind', 'members', 'min_approvals', 1,
             'approvers', jsonb_build_array($6::text))),
           jsonb_build_object($5::text, $7::text), $8) RETURNING id`,
        [w.ws, planted.post, planted.version, policy, planted.variant, w.owner.id, print, w.editor.id],
      )
    ).rows[0].id as string;
  });
}

export const keyFor = (
  w: McpWorld,
  scopes: Scope[],
  o: { creator?: User; workspaces?: string[] } = {},
): Promise<Minted> => mintKey(w, scopes, o);

// An OAuth access token for the /mcp audience, the member's grant for the named workspaces.
export async function tokenFor(
  w: McpWorld,
  who: User,
  workspaces: string[],
  scopes: Scope[],
): Promise<string> {
  const clientId = await seedClient(w, { scopes: [...scopes, "offline_access"] });
  const issued = await issue(w, who, {
    clientId,
    workspaceIds: workspaces,
    scope: scopes.join(" "),
    resource: MCP,
  });
  return issued.access;
}
