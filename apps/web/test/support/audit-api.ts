import { vi } from "vitest";
import { type Api, json, stubApi } from "./app";

type Answer = (query: URLSearchParams, body: unknown) => Response | Promise<Response>;

/** The answers of the audit screens, laid over the shared stub. */
export interface AuditApi extends Api {
  log?: Answer;
  orgLog?: Answer;
  floor?: Answer;
  saveFloor?: Answer;
  verify?: Answer;
  exportRequest?: Answer;
  exportStatus?: Answer;
  exportList?: Answer;
  retention?: Answer;
  saveRetention?: Answer;
}

const WORKSPACE = /^\/api\/v1\/workspaces\/[^/]+\/audit-(logs|verify|exports|retention)(?:\/[^/]+)?$/;

function organizationOverlay(api: AuditApi, url: URL, method: string, body: unknown) {
  if (/^\/api\/v1\/organizations\/[^/]+\/audit-logs$/.test(url.pathname))
    return api.orgLog?.(url.searchParams, body);
  if (/^\/api\/v1\/organizations\/[^/]+\/audit-retention-floor$/.test(url.pathname))
    return (method === "PUT" ? api.saveFloor : api.floor)?.(url.searchParams, body);
  return undefined;
}

function overlay(api: AuditApi, path: string, init: RequestInit | undefined) {
  const url = new URL(path, "http://same-origin.invalid");
  const method = init?.method ?? "GET";
  const body: unknown = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
  const organization = organizationOverlay(api, url, method, body);
  if (organization !== undefined) return organization;
  const [, kind] = WORKSPACE.exec(url.pathname) ?? [];
  if (kind === "logs") return api.log?.(url.searchParams, body);
  if (kind === "verify") return api.verify?.(url.searchParams, body);
  if (kind === "exports") {
    const one = /audit-exports\/[^/]+$/.test(url.pathname);
    const answer = method === "POST" ? api.exportRequest : one ? api.exportStatus : api.exportList;
    return answer?.(url.searchParams, body);
  }
  if (kind === "retention")
    return (method === "PUT" ? api.saveRetention : api.retention)?.(url.searchParams, body);
  return undefined;
}

export function stubAuditApi(api: AuditApi = {}) {
  const base = stubApi(api);
  const stub = vi.fn((path: string, init?: RequestInit) => {
    const answer = overlay(api, path, init);
    return answer === undefined ? base(path, init) : Promise.resolve(answer);
  });
  vi.stubGlobal("fetch", stub);
  return stub;
}

export const auditRow = (n: number, change: Record<string, unknown> = {}) => ({
  id: `0190a000-0000-7000-8000-00000000c${String(n).padStart(3, "0")}`,
  at: "2026-11-27T10:00:00.000Z",
  actor_kind: "user",
  actor_ref: "0190a000-0000-7000-8000-0000000000aa",
  actor_name: "Person Sample",
  actor_deleted: false,
  action: "post.created",
  resource_kind: "post",
  resource_id: `post-${n}`,
  request_id: `req-${n}`,
  metadata: {},
  ...change,
});

export const auditPage = (rows: unknown[], next: string | null = null) =>
  json({ data: rows, meta: { next_cursor: next } });
