import { vi } from "vitest";
import { json, refusal, stubApi } from "./app";

// The client review pages' answers, as the server shapes them; a test overrides only what it is about.
type Answer = () => Response | Promise<Response>;

export const REQUEST_ID = "0190a000-0000-7000-8000-0000000000b1";
export const EDIT_ID = "0190a000-0000-7000-8000-0000000000b2";
const POST_ID = "0190a000-0000-7000-8000-0000000000c1";
const VERSION_ID = "0190a000-0000-7000-8000-0000000000d1";
const MEDIA_ID = "0190a000-0000-7000-8000-0000000000e9";

export const SHELL = {
  contact_name: "Client One",
  workspace_name: "Acme One",
  locale: "en",
  expires_at: "2099-12-01T10:00:00.000Z",
  branding: { product_name: null, colours: null, has_logo: false },
};

const card = (id: string, over: Record<string, unknown> = {}) => ({
  request_id: id,
  post_id: POST_ID,
  version_id: VERSION_ID,
  kind: "publish",
  due_at: "2099-06-01T09:00:00.000Z",
  preview: "Launch day is here",
  channels: ["Acme Page"],
  thumb_media_id: null,
  decision: null,
  decided_at: null,
  open_comments: 0,
  held: false,
  ...over,
});
export const WAITING = [
  card(REQUEST_ID, { thumb_media_id: MEDIA_ID }),
  card(EDIT_ID, { kind: "edit", preview: "A corrected price" }),
];
export const DECIDED = [card(REQUEST_ID, { decision: "approve", decided_at: "2099-05-01T10:00:00.000Z" })];

export const requestView = (over: Record<string, unknown> = {}) => ({
  request_id: REQUEST_ID,
  post_id: POST_ID,
  version_id: VERSION_ID,
  version_no: 1,
  kind: "publish",
  state: "open",
  stale: false,
  replaced: false,
  can_decide: true,
  decide_reason: null,
  undo_until: null,
  due_at: "2099-06-01T09:00:00.000Z",
  decisions: [],
  variants: [
    {
      ref: 0,
      channel: { display_name: "Acme Page", handle: null },
      locale: null,
      post_type: "text",
      text: [
        { kind: "text", text: "Launch day: <script>alert(1)</script> read " },
        { kind: "link", href: "https://example.test/launch", text: "https://example.test/launch" },
      ],
      text_is_draft: true,
      parts: [],
      media: [],
      schedule: { local_due: "2099-06-01T09:00:00", due_tz: "UTC", due_at: "2099-06-01T09:00:00.000Z" },
      send: null,
    },
  ],
  can_hold: false,
  held: false,
  ...over,
});

export const COMMENTS = [
  {
    id: "0190a000-0000-7000-8000-0000000000f1",
    body: [{ kind: "text", text: "Please check the date" }],
    anchor: null,
    resolved: false,
    created_at: "2099-05-01T10:00:00.000Z",
    mine: true,
    from_team: false,
    edited: false,
  },
  {
    id: "0190a000-0000-7000-8000-0000000000f2",
    body: [{ kind: "text", text: "Fixed in the new copy" }],
    anchor: null,
    resolved: true,
    created_at: "2099-05-02T10:00:00.000Z",
    mine: false,
    from_team: true,
    edited: false,
  },
];

export interface PortalApi {
  header?: Answer;
  waiting?: Answer;
  decided?: Answer;
  view?: Answer;
  comments?: Answer;
  decide?: Answer;
  bulk?: Answer;
  undo?: Answer;
  comment?: Answer;
  unsent?: Answer;
  hold?: Answer;
}

const page = (rows: unknown[]) => json({ data: rows, meta: { next_cursor: null } });

function answerFor(api: PortalApi, url: URL, method: string): Answer | undefined {
  const { pathname } = url;
  if (pathname === "/api/portal/shell") return api.header ?? (() => json({ data: SHELL }));
  if (pathname === "/api/portal/review") {
    if (url.searchParams.get("unsent") === "true") return api.unsent ?? (() => page([]));
    const decided = url.searchParams.get("decided") === "true";
    return decided ? (api.decided ?? (() => page(DECIDED))) : (api.waiting ?? (() => page(WAITING)));
  }
  if (pathname === "/api/portal/review/bulk-approve") {
    return api.bulk ?? (() => json({ data: { results: [] } }));
  }
  if (!pathname.startsWith("/api/portal/review/")) return undefined;
  const [, route = ""] = /^\/api\/portal\/review\/[^/]+(?:\/(.*))?$/.exec(pathname) ?? [];
  return requestAnswer(api, route, method);
}

function requestAnswer(api: PortalApi, route: string, method: string): Answer | undefined {
  const reading = method === "GET";
  const answers: Record<string, Answer | undefined> = {
    "GET ": api.view ?? (() => json({ data: requestView() })),
    "GET comments": api.comments ?? (() => page(COMMENTS)),
    "POST comments": api.comment ?? (() => json({ data: COMMENTS[0] })),
    "POST decide": api.decide ?? (() => json({ data: { outcome: "approved", request_state: "approved" } })),
    "POST undo": api.undo ?? (() => json({ data: { request_id: REQUEST_ID, state: "open" } })),
    "POST hold":
      api.hold ?? (() => json({ data: { request_id: REQUEST_ID, channels: [{ ref: 0, answer: "held" }] } })),
  };
  return answers[`${reading ? "GET" : "POST"} ${route}`];
}

/** The member-app stub plus the client review routes; every other path falls through to it. */
export function stubPortal(api: PortalApi = {}) {
  const base = stubApi();
  const stub = vi.fn((path: string, init?: RequestInit) => {
    const url = new URL(path, "http://same-origin.invalid");
    const answer = answerFor(api, url, init?.method ?? "GET");
    return answer ? Promise.resolve(answer()) : base(path, init);
  });
  vi.stubGlobal("fetch", stub);
  return stub;
}

export const ended = () => refusal("unauthenticated", 401);
