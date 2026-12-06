import { vi } from "vitest";
import { type Api, json, stubApi } from "./app";

type Answer = (url: URL) => Response | Promise<Response>;

/** The answers of the all-clients reads and the bulk approval, laid over the shared stub. */
export interface AllClientsApi extends Api {
  clients?: Answer;
  approvals?: Answer;
  channels?: Answer;
  calendar?: Answer;
  bulk?: (workspace: string, body: { request_ids: string[] }) => Response | Promise<Response>;
}

const READ = /^\/api\/v1\/organizations\/[^/]+\/all-clients(?:\/(approvals|channels|calendar))?$/;
const BULK = /^\/api\/v1\/workspaces\/([^/]+)\/approval-requests\/bulk-approve$/;

function overlay(api: AllClientsApi, path: string, init: RequestInit | undefined) {
  const url = new URL(path, "http://same-origin.invalid");
  const method = init?.method ?? "GET";
  const read = READ.exec(url.pathname);
  if (method === "GET" && read) return (api[(read[1] ?? "clients") as "clients"] ?? (() => undefined))(url);
  const bulk = BULK.exec(url.pathname);
  if (method === "POST" && bulk && typeof init?.body === "string") {
    return api.bulk?.(bulk[1] ?? "", JSON.parse(init.body) as { request_ids: string[] });
  }
  return undefined;
}

export function stubAllClientsApi(api: AllClientsApi = {}) {
  const base = stubApi(api);
  const stub = vi.fn((path: string, init?: RequestInit) => {
    const answer = overlay(api, path, init);
    return answer === undefined ? base(path, init) : Promise.resolve(answer);
  });
  vi.stubGlobal("fetch", stub);
  return stub;
}

export const pagedAnswer =
  (rows: unknown[], next: string | null = null): Answer =>
  () =>
    json({ data: rows, meta: { next_cursor: next } });

export const clientOf = (n: number, over: Record<string, unknown> = {}) => ({
  workspace_id: `w${n}`,
  name: `Client ${n}`,
  colour: null,
  needs_check: 0,
  failed: 0,
  reconnect: 0,
  approvals_waiting: 0,
  next_post_at: "2026-12-20T09:00:00.000Z",
  last_result_at: "2026-12-01T09:00:00.000Z",
  channel_health: "ok",
  urgency: 0,
  ...over,
});

const uuid = (kind: string, n: number) => `${kind}0000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
export const requestId = (n: number) => uuid("a", n);

export const approvalOf = (n: number, workspace: number, over: Record<string, unknown> = {}) => ({
  workspace_id: `w${workspace}`,
  workspace_name: `Client ${workspace}`,
  workspace_colour: null,
  request_id: requestId(n),
  kind: "publish",
  version_no: 1,
  created_at: "2026-12-01T09:00:00.000Z",
  may_decide: true,
  stale: false,
  preview: `Post number ${n}`,
  channels: ["Main page"],
  ...over,
});

export const channelOf = (n: number, workspace: number, over: Record<string, unknown> = {}) => ({
  workspace_id: `w${workspace}`,
  channel_id: uuid("c", n),
  workspace_name: `Client ${workspace}`,
  workspace_colour: null,
  display_name: `Channel ${n}`,
  nickname: null,
  provider_id: "fixture_oauth",
  provider_name: "Fixture Network",
  secret_kind: null,
  connection_state: "needs_reconnect",
  reconnect_deadline: "2026-12-30T09:00:00.000Z",
  token_expires_at: null,
  can_reconnect: true,
  ...over,
});
