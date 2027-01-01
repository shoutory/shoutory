import { i18n, type Messages } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { ROLE_PERMISSIONS } from "@shoutory/core/authz";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { createMemoryRouter, matchRoutes, type RouteObject, RouterProvider } from "react-router";
import { vi } from "vitest";
import { routes } from "../../src/routes";
import { PHONE } from "../../src/ui/use-media-query";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const catalogs = import.meta.glob<{ messages: Messages }>("../../src/messages/*.po", { eager: true });

// The signed-in shell loads these as it opens a page, which no test waits for: the real modules are here before the
// first page, as the messages are. A test that mocks one of them still gets its mock.
await Promise.all([
  vi.importActual("@shoutory/core/reasons/catalog"),
  vi.importActual("@shoutory/core/reasons/en"),
  vi.importActual("@shoutory/core/reasons/ar"),
]);

export interface Organization {
  id: string;
  name: string;
  slug: string;
  type: "agency" | "team" | "personal";
  org_role: "owner" | "admin" | "member";
}
export interface Workspace {
  id: string;
  organization_id: string;
  name: string;
  slug: string;
  role: "owner" | "admin" | "editor" | "approver" | "viewer";
  archived_at: string | null;
  avatar: string | null;
  organization_type: "agency" | "team" | "personal";
  ai_writing?: boolean;
}

const ACTIVE = { archived_at: null, avatar: null } as const;

export const ORGS: Organization[] = [
  { id: "o1", name: "Acme Agency", slug: "acme", type: "agency", org_role: "owner" },
  { id: "o2", name: "Beta Team", slug: "beta", type: "team", org_role: "owner" },
];
export const WORKSPACES: Workspace[] = [
  {
    id: "w1",
    organization_id: "o1",
    name: "Acme One",
    slug: "acme-one",
    role: "owner",
    ...ACTIVE,
    organization_type: "agency",
  },
  {
    id: "w2",
    organization_id: "o1",
    name: "Acme Two",
    slug: "acme-two",
    role: "owner",
    ...ACTIVE,
    organization_type: "agency",
  },
  {
    id: "w3",
    organization_id: "o2",
    name: "Beta Main",
    slug: "beta-main",
    role: "owner",
    ...ACTIVE,
    organization_type: "team",
  },
];

export const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
export const refusal = (code: string, status: number, details?: Record<string, string | boolean>) =>
  json(
    {
      error: {
        code,
        message: "words the user must never see",
        requestId: "req-42",
        ...(details ? { details } : {}),
      },
    },
    status,
  );
const page = (rows: unknown[]) => json({ data: rows, meta: { next_cursor: null } });

export const pageOf = (rows: unknown[]) => () => page(rows);
/** A list answered over several pages, one per call, each but the last pointing at the next. */
export const pagesOf = (...pages: unknown[][]) => {
  let read = 0;
  return () => {
    const rows = pages[read] ?? [];
    read += 1;
    return json({ data: rows, meta: { next_cursor: read < pages.length ? `cursor-${read}` : null } });
  };
};
type DataRouter = ReturnType<typeof createMemoryRouter>;
type ShownRouter = { router: DataRouter; tree: RouteObject[] };
let shown: ShownRouter | undefined;

const NAVIGATION_POLLS = 100;
const POLL_MS = 5;
const NAVIGATION_HOPS = 3;

// A navigation to a page whose code has not loaded yet ends a moment later. The code is waited for, then the navigation
// for a bounded time (a test may hold a loader on purpose), with no timer under fake timers so their clock is kept.
async function navigationReady({ router, tree }: ShownRouter) {
  const tick = () =>
    vi.isFakeTimers() ? Promise.resolve() : new Promise((done) => setTimeout(done, POLL_MS));
  // A press that signs in or accepts an invitation starts its navigation a macrotask after a request answered, and a
  // page that redirects starts the next one after it shows, so a pause is made before each look.
  for (let hop = 0; hop < NAVIGATION_HOPS; hop += 1) {
    await tick();
    if (!router.state.navigation.location) return;
    await oneNavigation({ router, tree }, tick);
  }
}

async function oneNavigation({ router, tree }: ShownRouter, tick: () => Promise<unknown>) {
  const target = router.state.navigation.location;
  if (!target) return;
  await Promise.allSettled(
    (matchRoutes(tree, target) ?? []).map((match) =>
      typeof match.route.lazy === "function" ? (match.route.lazy as () => Promise<unknown>)() : undefined,
    ),
  );
  const navigating = () => router.state.navigation.state !== "idle";
  for (let poll = 0; poll < NAVIGATION_POLLS && navigating(); poll += 1) {
    await tick();
  }
}

export const settle = () =>
  act(async () => {
    if (shown) await navigationReady(shown);
  });

/** Makes `settle` follow this router, for a test that builds its own. */
export async function follow(router: ShownRouter["router"], tree: RouteObject[]) {
  shown = { router, tree };
  await settle();
}

// The server answers each workspace with the name and the codes of the caller's role. A fixture names only the role,
// so the codes of that built-in role are filled in here, as the server derives them.
const ROLE_NAMES: Record<string, string> = {
  owner: "Owner",
  admin: "Admin",
  editor: "Editor",
  approver: "Approver",
  viewer: "Viewer",
};
export const builtInRoles = () =>
  Object.keys(ROLE_NAMES).map((key) => ({
    id: `role-${key}`,
    key,
    name: ROLE_NAMES[key] ?? key,
    permissions: [...((ROLE_PERMISSIONS as Record<string, readonly string[] | undefined>)[key] ?? [])],
    custom: false,
    member_count: 0,
    invitation_count: 0,
  }));
// The server also says, for each member, whether they need approval and whether the caller may change that.
const memberRow = (row: Record<string, unknown>) =>
  "user_id" in row ? { needs_approval: false, switchable: false, ...row } : row;
function filledRow(input: Record<string, unknown>): Record<string, unknown> {
  // A workspace's answer says which of the person's app posts would wait for approval.
  const row = "slug" in input ? { app_approval_origins: [], ...memberRow(input) } : memberRow(input);
  const role = typeof row.role === "string" ? row.role : undefined;
  const invited = typeof row.role_key === "string" ? row.role_key : undefined;
  if (invited !== undefined && row.role_name === undefined)
    return { ...row, role_name: ROLE_NAMES[invited] ?? invited };
  if (role === undefined || row.permissions !== undefined) return row;
  const held = (ROLE_PERMISSIONS as Record<string, readonly string[] | undefined>)[role] ?? [];
  return { ...row, role_name: row.role_name ?? ROLE_NAMES[role] ?? role, permissions: [...held] };
}
const withCodes = (answer: () => Response | Promise<Response>) => async (): Promise<Response> => {
  const response = await answer();
  if (!response.ok) return response;
  const body = (await response.clone().json()) as { data?: Array<Record<string, unknown>> };
  if (!Array.isArray(body.data)) return response;
  return json({ ...body, data: body.data.map(filledRow) }, response.status);
};

type Answer = () => Response | Promise<Response>;
export interface Api {
  session?: Answer;
  organizations?: Answer;
  workspaces?: Answer;
  signOut?: Answer;
  saveLocale?: Answer;
  signIn?: Answer;
  verifyTotp?: Answer;
  verifyBackupCode?: Answer;
  verifyPassword?: Answer;
  myExport?: Answer;
  requestMyExport?: Answer;
  eraseMe?: Answer;
  brand?: Answer;
  saveBrand?: Answer;
  resend?: Answer;
  signUpMode?: Answer;
  signUp?: Answer;
  verifyEmail?: Answer;
  magicLink?: Answer;
  magicConfirm?: Answer;
  requestReset?: Answer;
  resetPassword?: Answer;
  choosePassword?: Answer;
  enable?: Answer;
  acceptInvitation?: Answer;
  peekInvitation?: Answer;
  joinInvitation?: Answer;
  profile?: Answer;
  putPicture?: Answer;
  deletePicture?: Answer;
  createOrganization?: Answer;
  createWorkspace?: Answer;
  workspaceProfile?: Answer;
  patchWorkspace?: Answer;
  entitlements?: Answer;
  sessions?: Answer;
  revokeSession?: Answer;
  revokeOthers?: Answer;
  changePassword?: Answer;
  twoFactorStatus?: Answer;
  generateCodes?: Answer;
  emailChange?: Answer;
  emailChangeConfirm?: Answer;
  adminLink?: Answer;
  members?: Answer;
  roles?: Answer;
  createRole?: Answer;
  updateRole?: Answer;
  archiveRole?: Answer;
  invitations?: Answer;
  orgMembers?: Answer;
  orgInvitations?: Answer;
  ssoDiscover?: Answer;
  ssoStart?: Answer;
  ssoConfig?: Answer;
  ssoWrite?: Answer;
  ssoCheck?: Answer;
  orgBranding?: Answer;
  orgBrandingSave?: Answer;
  senderCheck?: Answer;
  shareBranding?: Answer;
  inviteToOrg?: Answer;
  removeOrgMember?: Answer;
  revokeOrgInvitation?: Answer;
  newOrgInvitationLink?: Answer;
  acceptOrgInvitation?: Answer;
  changeRole?: Answer;
  removeMember?: Answer;
  setNeedsApproval?: Answer;
  approvalPolicy?: Answer;
  leave?: Answer;
  invite?: Answer;
  revokeInvitation?: Answer;
  newInvitationLink?: Answer;
  noticeCount?: Answer;
  noticeList?: Answer;
  markRead?: Answer;
  markAllRead?: Answer;
  portalPage?: Answer;
  portalOpen?: Answer;
  portalNewLink?: Answer;
  portalSession?: Answer;
  sharePage?: Answer;
  shareOpen?: Answer;
  shareCalendar?: Answer;
  sharePreview?: Answer;
  shareConnect?: Answer;
  shareConnectStart?: Answer;
  shareComment?: Answer;
  shareLinks?: Answer;
  createShareLink?: Answer;
  revokeShareLink?: Answer;
  portalContacts?: Answer;
  portalGrants?: Answer;
  addContact?: Answer;
  issueGrant?: Answer;
  handedLinks?: Answer;
  setHandedLinks?: Answer;
  handGrant?: Answer;
  resendGrant?: Answer;
  revokeGrant?: Answer;
  admin?: Answer;
  adminFlags?: Answer;
  overrideFlag?: Answer;
  adminSettings?: Answer;
  setSignup?: Answer;
  adminMonitoring?: Answer;
  adminAttention?: Answer;
  adminNumbers?: Answer;
  dismissCopy?: Answer;
  saveNotice?: Answer;
  storageCheck?: Answer;
  mailCheck?: Answer;
  mailTest?: Answer;
  adminSystem?: Answer;
  adminProviders?: Answer;
  socialProviders?: Answer;
  adminSocial?: Answer;
  socialAccounts?: Answer;
  socialStart?: Answer;
  socialLink?: Answer;
  socialUnlink?: Answer;
  setSocial?: Answer;
  channel?: Answer;
  channelList?: (query: URLSearchParams, workspace: string) => Response | Promise<Response>;
  providers?: Answer;
  check?: Answer;
  connectStart?: Answer;
  connectSecret?: Answer;
  challengeStatus?: Answer;
  challengeRenew?: Answer;
  challengeComplete?: Answer;
  mediaList?: (query: URLSearchParams, workspace: string) => Response | Promise<Response>;
  medium?: Answer;
  workspaceStorage?: Answer;
  mediaFit?: (query: URLSearchParams) => Response | Promise<Response>;
  mediaPatch?: MediumAnswer;
  mediaDelete?: MediumAnswer;
  archive?: (action: string, workspace: string) => Response | Promise<Response>;
  /** The answers of the export, deletion and operator screens; each key replaces the default for its call. */
  lifecycle?: Partial<Record<LifecycleKey, Answer>>;
  /** The attention list of a workspace; absent, nothing needs a person. */
  attention?: Answer;
  /** The workspace notes: a read answers the saved text, a save answers what was saved. */
  notes?: (method: string, body: unknown, ifMatch: string | null) => Response | Promise<Response>;
  /** The words to avoid, in the same way; absent, the writing features are off. */
  brandKit?: (method: string, body: unknown, ifMatch: string | null) => Response | Promise<Response>;
}
type MediumAnswer = (id: string, body: unknown) => Response | Promise<Response>;

export const mediaRow = (change: Record<string, unknown> = {}) => ({
  id: "0190a000-0000-7000-8000-0000000000f1",
  file_name: "photo.png",
  mime: "image/png",
  byte_size: 2048,
  width: 640,
  height: 480,
  duration_ms: null,
  sha256: "a".repeat(64),
  state: "ready",
  reject_reason: null,
  in_library: true,
  tags: [],
  alt_text: null,
  source: "upload",
  created_at: "2026-11-22T10:00:00.000Z",
  derivatives: { thumb: "ready", stripped: "ready" },
  actions: ["edit", "delete"],
  ...change,
});

export const mediaPage = (rows: unknown[], nextCursor: string | null = null) =>
  json({ data: rows, meta: { next_cursor: nextCursor } });

export const START_URL = "https://provider.example.test/authorize?state=flow-state-1";

// Ids in the form the server writes (lower-case UUIDs); the older fixtures use `w1`.
export const CONNECT_WS = "0190a000-0000-7000-8000-0000000000c1";
export const CONNECT_CHANNEL = "0190a000-0000-7000-8000-0000000000d1";
export const uuidWorkspaces = (role = "owner", change: Record<string, unknown> = {}) =>
  pageOf([
    {
      id: CONNECT_WS,
      organization_id: "o1",
      name: "Acme Connect",
      slug: "acme-connect",
      role,
      ...ACTIVE,
      organization_type: "agency",
      ...change,
    },
  ]);

export const channelRow = (change: Record<string, unknown> = {}) => ({
  id: CONNECT_CHANNEL,
  provider_id: "fixture_oauth",
  account_kind: "profile",
  display_name: "Acme Page",
  handle: "@acme_page",
  nickname: null,
  avatar: null,
  connection_state: "connected",
  state_reason: null,
  health: "ok",
  health_checked_at: "2026-11-22T10:00:00.000Z",
  token_expires_at: null,
  reconnect_deadline: null,
  capability_epoch: 0,
  actions: ["check"],
  ...change,
});

function channelAnswers(api: Api, pathname: string, method: string): Answer | undefined {
  const matches = /^\/api\/v1\/workspaces\/[^/]+\/channels\/[^/]+$/.test(pathname);
  return matches && method === "GET" ? (api.channel ?? (() => json({ data: channelRow() }))) : undefined;
}

export const PROVIDERS = [
  {
    id: "fixture_oauth",
    display_name: "Fixture Network",
    lifecycle: "ga",
    auth_kind: "oauth2_pkce",
    connectable: true,
    linkable: true,
    needs_instance_host: false,
    needs_login_hint: false,
    needs_public_origin: false,
    secret_kind: null,
  },
];

export const ADMIN_PROVIDERS = [
  {
    id: "fixture_oauth",
    display_name: "Fixture Network",
    lifecycle: "ga",
    auth_kind: "oauth2_pkce",
    needs_instance_host: false,
    registration: "redirect_uri",
    redirect_uri: "https://app.example.test/api/v1/connect/fixture_oauth/callback",
    api_version: "v2",
    api_ends_on: "2099-03-01",
  },
  {
    id: "fixture_instance",
    display_name: "Instance Network",
    lifecycle: "beta",
    auth_kind: "oauth2_pkce",
    needs_instance_host: true,
    registration: "per_server",
    redirect_uri: null,
    api_version: null,
    api_ends_on: null,
  },
];

export const channelPage = (
  rows: unknown[],
  nextCursor: string | null = null,
  actions: string[] = ["connect"],
) => json({ data: rows, meta: { next_cursor: nextCursor, actions } });

const oneMedium = () => json({ data: { ...mediaRow(), post_count: 0 } });
const noContent = () => new Response(null, { status: 204 });

function oneMediumAnswer(api: Api, method: string, id: string, body: unknown): Answer | undefined {
  if (method === "PATCH") return () => (api.mediaPatch ?? oneMedium)(id, body);
  if (method === "DELETE") return () => (api.mediaDelete ?? noContent)(id, body);
  return method === "GET" ? (api.medium ?? oneMedium) : undefined;
}

function mediaAnswers(
  api: Api,
  url: URL,
  method: string,
  [workspace, rest]: [string, string],
  body?: BodyInit | null,
): Answer | undefined {
  const one = /^media\/([^/]+)$/.exec(rest);
  const sent: unknown = typeof body === "string" ? JSON.parse(body) : undefined;
  if (one) return oneMediumAnswer(api, method, one[1] ?? "", sent);
  if (method !== "GET") return undefined;
  if (rest === "storage") return api.workspaceStorage;
  if (rest === "media") return () => (api.mediaList ?? (() => mediaPage([])))(url.searchParams, workspace);
  if (/^media\/[^/]+\/fit$/.test(rest))
    return () => (api.mediaFit ?? (() => mediaPage([])))(url.searchParams);
  return undefined;
}

const archived = (action: string, workspace: string) =>
  json({ data: { id: workspace, archived_at: action === "archive" ? "2026-11-26T10:00:00.000Z" : null } });

export type LifecycleKey =
  | "exports"
  | "requestExport"
  | "manifest"
  | "grace"
  | "deleteWorkspace"
  | "restoreWorkspace"
  | "orgGrace"
  | "deleteOrg"
  | "restoreOrg"
  | "users"
  | "suspend"
  | "passwordLink"
  | "adminWorkspaces"
  | "adminRestore";

const NO_GRACE = { data: { requested_at: null, purge_after: null } };
const LIFECYCLE: [RegExp, string, LifecycleKey, Answer][] = [
  [/^\/api\/v1\/workspaces\/[^/]+\/data-exports$/, "GET", "exports", () => page([])],
  [
    /^\/api\/v1\/workspaces\/[^/]+\/data-exports$/,
    "POST",
    "requestExport",
    () => json({ data: { id: "x1", state: "queued" } }, 201),
  ],
  [
    /^\/api\/v1\/workspaces\/[^/]+\/data-exports\/[^/]+\/files\/manifest\.json$/,
    "GET",
    "manifest",
    () => json({ format: "jsonl", files: [{ table: "posts" }, { table: "channels" }] }),
  ],
  [/^\/api\/v1\/workspaces\/[^/]+\/deletion$/, "GET", "grace", () => json(NO_GRACE)],
  [
    /^\/api\/v1\/workspaces\/[^/]+\/deletion$/,
    "POST",
    "deleteWorkspace",
    () => json({ data: { id: "w1", purge_after: "2027-01-10T09:00:00.000Z" } }, 201),
  ],
  [
    /^\/api\/v1\/workspaces\/[^/]+\/deletion\/restore$/,
    "POST",
    "restoreWorkspace",
    () => json({ data: { id: "w1" } }),
  ],
  [/^\/api\/v1\/organizations\/[^/]+\/deletion$/, "GET", "orgGrace", () => json(NO_GRACE)],
  [
    /^\/api\/v1\/organizations\/[^/]+\/deletion$/,
    "POST",
    "deleteOrg",
    () => json({ data: { id: "o1", purge_after: "2027-01-10T09:00:00.000Z" } }, 201),
  ],
  [
    /^\/api\/v1\/organizations\/[^/]+\/deletion\/restore$/,
    "POST",
    "restoreOrg",
    () => json({ data: { id: "o1" } }),
  ],
  [/^\/api\/v1\/admin\/users$/, "GET", "users", () => page([])],
  [
    /^\/api\/v1\/admin\/users\/[^/]+\/suspension$/,
    "POST",
    "suspend",
    () => json({ data: { id: "u2", suspended: true } }),
  ],
  [
    /^\/api\/v1\/admin\/users\/[^/]+\/password-link$/,
    "POST",
    "passwordLink",
    () => {
      const link = "https://app.example.test/auth/admin#p.password-link-1";
      return json({ data: { link, expires_in_seconds: 3600 } }, 201);
    },
  ],
  [/^\/api\/v1\/admin\/workspaces$/, "GET", "adminWorkspaces", () => page([])],
  [
    /^\/api\/v1\/admin\/workspaces\/[^/]+\/restore$/,
    "POST",
    "adminRestore",
    () => json({ data: { id: "w1" } }),
  ],
];

function lifecycleAnswers(api: Api, pathname: string, method: string): Answer | undefined {
  const found = LIFECYCLE.find(([pattern, verb]) => verb === method && pattern.test(pathname));
  return found ? (api.lifecycle?.[found[2]] ?? found[3]) : undefined;
}

function archiveAnswers(api: Api, pathname: string, method: string): Answer | undefined {
  const [, workspace = "", action = ""] =
    /^\/api\/v1\/workspaces\/([^/]+)\/(archive|unarchive)$/.exec(pathname) ?? [];
  return method === "POST" && action !== "" ? () => (api.archive ?? archived)(action, workspace) : undefined;
}

function contextAnswers(
  api: Api,
  request: { url: URL; method: string; init?: RequestInit | undefined },
): Answer | undefined {
  const [, , rest = ""] = /^\/api\/v1\/workspaces\/([^/]+)\/(.*)$/.exec(request.url.pathname) ?? [];
  if (request.method === "GET" && rest === "attention") {
    return api.attention ?? (() => json({ data: { items: [] } }));
  }
  if (rest !== "notes" && rest !== "brand-kit") return undefined;
  const body = request.init?.body;
  const sent: unknown = typeof body === "string" ? JSON.parse(body) : undefined;
  const ifMatch = new Headers(request.init?.headers).get("if-match");
  if (rest === "brand-kit") {
    const none = () => json({ data: { banned_words: [], version: 1 } });
    return () => (api.brandKit ? api.brandKit(request.method, sent, ifMatch) : none());
  }
  return () =>
    api.notes
      ? api.notes(request.method, sent, ifMatch)
      : json({
          data: { text: request.method === "PUT" ? (sent as { text: string }).text : "", version: 1 },
        });
}

function hubAnswers(api: Api, url: URL, method: string, body?: BodyInit | null): Answer | undefined {
  const [, workspace = "", rest = ""] = /^\/api\/v1\/workspaces\/([^/]+)\/(.*)$/.exec(url.pathname) ?? [];
  if (workspace === "") return undefined;
  if (method === "GET" && rest === "channels") {
    return () => (api.channelList ?? (() => channelPage([channelRow()])))(url.searchParams, workspace);
  }
  if (/^(media|storage$)/.test(rest)) return mediaAnswers(api, url, method, [workspace, rest], body);
  if (method === "GET" && rest === "providers") return api.providers ?? (() => json({ data: PROVIDERS }));
  if (method === "POST" && /^channels\/[^/]+\/check$/.test(rest)) {
    return api.check ?? (() => json({ data: channelRow({ health_checked_at: "2026-11-22T11:00:00.000Z" }) }));
  }
  if (method === "POST" && /^connect\/[^/]+\/start$/.test(rest)) {
    return api.connectStart ?? (() => json({ data: { authorize_url: START_URL } }));
  }
  return secretAnswers(api, method, rest);
}

export const SECRET_CHANNEL = "0190a000-0000-7000-8000-0000000000d1";
export const CHALLENGE_ID = "0190a000-0000-7000-8000-0000000000d2";
export const challengeAnswer = (word: string) =>
  json({ data: { challenge_id: CHALLENGE_ID, word, expires_at: "2026-11-27T12:10:00.000Z" } });

// The paste step and the challenge it may open: the status read, a new word and the completion.
function secretAnswers(api: Api, method: string, rest: string): Answer | undefined {
  if (method === "POST" && /^connect\/[^/]+\/secret$/.test(rest)) {
    return api.connectSecret ?? (() => json({ data: { channel_id: SECRET_CHANNEL } }));
  }
  if (method === "GET" && /^connect\/[^/]+\/challenge\/[^/]+$/.test(rest)) {
    return api.challengeStatus ?? (() => json({ data: { state: "waiting", chat_title: null } }));
  }
  if (method === "POST" && /^connect\/[^/]+\/challenge\/[^/]+\/renew$/.test(rest)) {
    return (
      api.challengeRenew ??
      (() => json({ data: { word: "newword234", expires_at: "2026-11-27T12:20:00.000Z" } }))
    );
  }
  if (method === "POST" && /^connect\/[^/]+\/challenge\/[^/]+\/complete$/.test(rest)) {
    return api.challengeComplete ?? (() => json({ data: { channel_id: SECRET_CHANNEL } }));
  }
  return undefined;
}

const SEEN = "2026-11-19T10:00:00.000Z";
const block = { as_of: SEEN, age_seconds: 0 };

/** One running server as the monitoring answer lists it. */
export const SERVER = {
  id: "0190a000-0000-7000-8000-00000000ab12",
  name: "server-one",
  role: "all",
  version: "1.2.3",
  started_at: "2026-11-19T08:00:00.000Z",
  seen_at: SEEN,
  state: "running",
  figures_at: SEEN,
  figures_old: false,
  cpu: { used: 0.25, allowed: 4 },
  memory: { peak: 536_870_912, limit: 2_147_483_648, machine: 8_589_934_592 },
  storage: { free: 53_687_091_200, total: 107_374_182_400 },
  kills_day: 0,
  requests_hour: { total: 120, failed: 0, refused: 2 },
  ffmpeg: "7.1",
};

export const DATABASE = {
  name: "shoutory",
  version: "18.1",
  size_bytes: 52_428_800,
  connections_used: 14,
  connections_own: 12,
  connections_other: 2,
  connections_about: false,
  connections_max: 97,
  longest_transaction_seconds: 0,
  standbys: [] as { caught_up: boolean; delay_seconds: number | null }[],
};

const SENT = {
  provider_id: "fixture_oauth",
  published: 7,
  partly_published: 0,
  failed: 0,
  missed: 0,
  recorded: 0,
  late: 0,
};

/** A quiet install: one server, one database, nothing wrong. */
export const MONITORING = {
  now: SEEN,
  causes: {
    ...block,
    list: [] as { cause: string; count?: number; provider_id?: string }[],
    unavailable: [],
  },
  copies: {
    ...block,
    list: [SERVER],
    total: {
      cpu_used: 0.25,
      memory_peak: 536_870_912,
      memory_limit: 2_147_483_648,
      requests_hour: { total: 120, failed: 0, refused: 2 },
    },
    versions: ["1.2.3"],
  },
  requests: {
    ...block,
    last_hour: { total: 120, failed: 0, refused: 2, p95: { ms: 250, over: false } },
    last_day: { total: 900, failed: 3, refused: 5, p95: { ms: 10_000, over: true } },
  },
  publishing: {
    ...block,
    day: [SENT],
    week: [{ ...SENT, published: 41 }],
    reasons: [] as { provider_id: string; reason: string | null; total: number }[],
    paused: [] as { provider_id: string; reason: string | null; total: number }[],
    api_versions: [{ provider_id: "fixture_oauth", expires_on: null as string | null }],
  },
  queue: {
    ...block,
    worker: { running: true, seen_at: SEEN },
    jobs_installed: true,
    job_lag_seconds: 3,
    outbox_lag_seconds: 2,
    jobs_waiting: 0,
    overdue_oldest_seconds: 0,
    open_states: [{ state: "pending", total: 5 }],
    stuck: 0,
    reconcile_backlog: 0,
    reconcile_overdue: 0,
  },
  work: {
    ...block,
    mail_set_up: true,
    mail: { waiting: 0, failed: 0 },
    webhooks: { waiting: 0, failed: 0 },
    media: { waiting: 0, failed: 0 },
    channels_to_reconnect: [] as { provider_id: string; total: number }[],
  },
  databases: { ...block, list: [DATABASE] },
  grow: {
    tight: "none",
    compose: true,
    connections: { needed: 54, free: 122 as number | null },
    steps: [
      { step: "worker", stops: false, now: 0, env: ["SHOUTORY_WORKERS=1"], blocked: null },
      { step: "web", stops: false, now: 1, env: null, blocked: "needs_balancer" },
      { step: "machine", stops: true, now: null, env: null, blocked: null },
      { step: "connections", stops: true, now: 197, env: ["SHOUTORY_MAX_CONNECTIONS=300"], blocked: null },
      { step: "database", stops: true, now: null, env: null, blocked: null },
      { step: "s3", stops: true, now: null, env: null, blocked: null },
    ] as { step: string; stops: boolean; now: number | null; env: string[] | null; blocked: string | null }[],
  },
};

const ENDED = { published: 8, partly_published: 1, failed: 1, missed: 2, recorded: 1, success_rate: 0.8 };
const NO_ENDING = {
  published: 0,
  partly_published: 0,
  failed: 0,
  missed: 0,
  recorded: 0,
  success_rate: null,
};

/** The platform's totals of the last 7 days, on an install that has published. */
export const NUMBERS = {
  as_of: SEEN,
  posts: ENDED,
  has_endings: true,
  by_network: [{ ...ENDED, provider_id: "fixture_oauth" }],
  by_origin: [{ ...ENDED, origin: "agents" }],
  by_day: [
    { day: "2026-11-12", published: 3, failed: 1 },
    { day: "2026-11-13", published: 0, failed: 0 },
    { day: "2026-11-14", published: 8, failed: 0 },
  ] as { day: string; published: number; failed: number }[] | null,
  organizations: { active: 1, idle: 0 },
  people: { total: 4, new: 2 as number | null },
  workspaces: { total: 3, new: 1 as number | null },
  channels: { total: 5, new: 0 as number | null },
  channels_to_reconnect: 1,
  scheduled: 12,
  files: 7,
  stored_bytes: 5_242_880,
  first_post: { organizations: 1, median_seconds: 7200 as number | null },
};

/** A new install: people and channels, and no post has finished. */
export const NO_NUMBERS = {
  ...NUMBERS,
  posts: NO_ENDING,
  has_endings: false,
  by_network: [],
  by_origin: [],
  organizations: { active: 0, idle: 1 },
  first_post: { organizations: 0, median_seconds: null },
};

export const SYSTEM = {
  version: "1.2.3",
  channel: "stable",
  migrations: { applied: 12, shipped: 12, pending: [] as string[] },
};

export const FLAGS = [
  {
    key: "new-composer",
    description: "The new composer",
    owner: "core-team",
    remove_by: "2099-01-01",
    default_on: false,
    instance_override: null,
    effective: false,
  },
  {
    key: "dark-launch",
    description: "Dark launch",
    owner: "core-team",
    remove_by: "2099-01-01",
    default_on: true,
    instance_override: false,
    effective: false,
  },
  {
    key: "old-thing",
    description: "Past its date",
    owner: "core-team",
    remove_by: "2000-01-01",
    default_on: false,
    instance_override: null,
    effective: false,
  },
];

function adminAnswers(api: Api, pathname: string, method: string): Answer | undefined {
  const route = pathname
    .replace(/\/flags\/[^/]+\/override$/, "/flags/*/override")
    .replace(/\/copies\/[^/]+\/dismiss$/, "/copies/*/dismiss");
  const answers: Record<string, Answer> = {
    "/api/v1/instance/admin:GET": api.admin ?? (() => json({ data: { admin: false } })),
    "/api/v1/admin/flags:GET": api.adminFlags ?? (() => json({ data: FLAGS })),
    "/api/v1/admin/flags/*/override:PUT":
      api.overrideFlag ?? (() => json({ data: { key: "new-composer", on: true } })),
    "/api/v1/admin/settings:GET": api.adminSettings ?? (() => json({ data: [] })),
    "/api/v1/admin/monitoring:GET": api.adminMonitoring ?? (() => json({ data: MONITORING })),
    "/api/v1/admin/monitoring/attention:GET": api.adminAttention ?? (() => json({ data: MONITORING.causes })),
    "/api/v1/admin/platform-numbers:GET": api.adminNumbers ?? (() => json({ data: NUMBERS })),
    "/api/v1/admin/copies/*/dismiss:POST": api.dismissCopy ?? (() => json({ data: { id: SERVER.id } })),
    "/api/v1/admin/notice:PUT": api.saveNotice ?? (() => json({ data: { notice: null } })),
    "/api/v1/admin/system:GET": api.adminSystem ?? (() => json({ data: SYSTEM })),
    "/api/v1/admin/providers:GET": api.adminProviders ?? (() => json({ data: ADMIN_PROVIDERS })),
    "/api/v1/admin/storage/check:POST":
      api.storageCheck ??
      (() =>
        json({
          data: { driver: "fs", writable: true, readable: true, free_bytes: 1_000_000, failure: null },
        })),
    "/api/v1/admin/mail/check:POST":
      api.mailCheck ?? (() => json({ data: { domain: "mail.example.test", records: [] } })),
    "/api/v1/admin/mail/test:POST": api.mailTest ?? (() => json({ data: { queued: true } })),
    "/api/v1/admin/settings/signup_enabled:PUT":
      api.setSignup ?? (() => json({ data: { key: "signup_enabled", value: true } })),
  };
  return answers[`${route}:${method}`];
}

export function membersFor(role: string) {
  const row = (id: string, name: string, as: string, status = "active") => ({
    user_id: id,
    name,
    image: null,
    role: as,
    status,
  });
  const others = [
    row("u2", "Admin Two", "admin"),
    row("u3", "Editor Three", "editor"),
    row("u4", "Viewer Four", "viewer"),
    row("u5", "Suspended Five", "editor", "suspended"),
  ];
  const self = row("u1", "Person Sample", role);
  return role === "owner" ? [self, ...others] : [row("u0", "Owner Zero", "owner"), self, ...others];
}
export const SHOWN_LINK = `https://shoutory.example.test/invite#shown${"a".repeat(38)}`;
export const INVITATIONS = [
  { id: "i1", email: "pending@example.test", role_key: "editor", expires_at: "2099-11-21T10:00:00.000Z" },
  { id: "i2", email: "old@example.test", role_key: "viewer", expires_at: "2026-11-01T10:00:00.000Z" },
];

function membersAnswers(api: Api, pathname: string, method: string): Answer | undefined {
  const base = "/api/v1/workspaces/w1";
  // A member or an invitation id in the path is any id: `*`.
  const route = pathname.replace(
    /\/(members|invitations|roles)\/(?!me\/)[^/]+(\/needs-approval|\/link)?$/,
    "/$1/*$2",
  );
  const answers: Record<string, Answer> = {
    [`${base}/members:GET`]: withCodes(api.members ?? (() => page(membersFor("admin")))),
    [`${base}/invitations:GET`]: withCodes(api.invitations ?? (() => page(INVITATIONS))),
    [`${base}/members/*/needs-approval:PUT`]:
      api.setNeedsApproval ?? (() => json({ data: { user_id: "u3", needs_approval: true } })),
    [`${base}/approval-policy:GET`]:
      api.approvalPolicy ?? (() => json({ data: { policy: null, approval_required: true } })),
    [`${base}/roles:GET`]: api.roles ?? (() => json({ data: builtInRoles() })),
    [`${base}/roles:POST`]:
      api.createRole ?? (() => json({ data: { id: "role-new", name: "New", permissions: [] } }, 201)),
    [`${base}/roles/*:PATCH`]:
      api.updateRole ?? (() => json({ data: { id: "role-custom", name: "Custom", permissions: [] } })),
    [`${base}/roles/*:DELETE`]: api.archiveRole ?? (() => json({ data: null })),
    [`${base}/members/me/leave:POST`]: api.leave ?? (() => json({ data: null })),
    [`${base}/invitations:POST`]:
      api.invite ?? (() => json({ data: { id: "i3", email: "new@example.test", role_key: "viewer" } }, 201)),
    [`${base}/members/*:PATCH`]: api.changeRole ?? (() => json({ data: { user_id: "u3", role: "viewer" } })),
    [`${base}/members/*:DELETE`]: api.removeMember ?? (() => json({ data: null })),
    [`${base}/invitations/*:DELETE`]: api.revokeInvitation ?? (() => json({ data: null })),
    [`${base}/invitations/*/link:POST`]:
      api.newInvitationLink ?? (() => json({ data: { id: "i4", link: SHOWN_LINK } }, 201)),
  };
  return answers[`${route}:${method}`];
}

export function orgMembersFor(role: string) {
  const row = (id: string, name: string, as: string) => ({ user_id: id, name, image: null, org_role: as });
  const others = [
    row("u2", "Admin Two", "admin"),
    row("u3", "Member Three", "member"),
    row("u4", "Billing Four", "billing"),
  ];
  const self = row("u1", "Person Sample", role);
  return role === "owner" ? [self, ...others] : [row("u0", "Owner Zero", "owner"), self, ...others];
}
export const ORG_INVITATIONS = [
  {
    id: "oi1",
    email: "pending-org@example.test",
    org_role: "member",
    expires_at: "2099-11-21T10:00:00.000Z",
  },
  { id: "oi2", email: "old-org@example.test", org_role: "admin", expires_at: "2026-11-01T10:00:00.000Z" },
];

export const SSO_CONFIG = {
  can_manage: true,
  session_max_hours: 12,
  provider: null,
  domains: [],
  mappings: [],
  owners: [{ user_id: "u1", name: "Person Sample", break_glass: false }],
};

export const BRANDING = {
  product_name: null,
  colours: null,
  logo: null,
  sender: null,
};

function organizationAnswers(api: Api, pathname: string, method: string): Answer | undefined {
  const base = "/api/v1/organizations/o1";
  const route = pathname.replace(/\/(members|invitations|break-glass)\/[^/]+(\/link)?$/, "/$1/*$2");
  const writes = api.ssoWrite ?? (() => json({ data: null }));
  const answers: Record<string, Answer> = {
    [`${base}/branding:GET`]: api.orgBranding ?? (() => json({ data: BRANDING })),
    [`${base}/branding:PUT`]: api.orgBrandingSave ?? (() => json({ data: { saved: true } })),
    [`${base}/branding/sender/check:POST`]:
      api.senderCheck ??
      (() => json({ data: { status: "not_verified", records: [], challenge: { name: "n", value: "v" } } })),
    [`${base}/sso:GET`]: api.ssoConfig ?? (() => json({ data: SSO_CONFIG })),
    [`${base}/sso/provider:PUT`]: writes,
    [`${base}/sso/domains:POST`]: writes,
    [`${base}/sso/domains/d1/enforcement:PUT`]: writes,
    [`${base}/sso/domains/d1/check:POST`]: api.ssoCheck ?? (() => json({ data: { verified: false } })),
    [`${base}/sso/break-glass/*:PUT`]: writes,
    [`${base}/sso/mappings:PUT`]: writes,
    [`${base}/sso/session-lifetime:PUT`]: writes,
    [`${base}/members:GET`]: api.orgMembers ?? (() => page(orgMembersFor("owner"))),
    [`${base}/members/*:DELETE`]: api.removeOrgMember ?? (() => json({ data: null })),
    [`${base}/invitations:GET`]: api.orgInvitations ?? (() => page(ORG_INVITATIONS)),
    [`${base}/invitations:POST`]:
      api.inviteToOrg ??
      (() => json({ data: { id: "oi3", email: "new@example.test", org_role: "member" } }, 201)),
    [`${base}/invitations/*:DELETE`]: api.revokeOrgInvitation ?? (() => json({ data: null })),
    [`${base}/invitations/*/link:POST`]:
      api.newOrgInvitationLink ?? (() => json({ data: { id: "oi4", link: SHOWN_LINK } }, 201)),
    "/api/v1/organization-invitations/accept:POST":
      api.acceptOrgInvitation ?? (() => json({ data: { organization_id: NEW_ORG } })),
  };
  return answers[`${route}:${method}`];
}

// The bell of the top bar reads the count of unread items and, once opened, the newest ones; an untouched workspace has none.
function noticeAnswers(api: Api, pathname: string, method: string): Answer | undefined {
  const [, tail] = /^\/api\/v1\/workspaces\/[^/]+\/notifications(\/.*)?$/.exec(pathname) ?? [];
  if (tail === undefined && !pathname.endsWith("/notifications")) return undefined;
  if (method === "GET" && tail === "/count") return api.noticeCount ?? (() => json({ data: { unread: 0 } }));
  if (method === "GET" && tail === undefined) return api.noticeList ?? (() => page([]));
  if (method === "POST" && tail === "/read") return api.markAllRead ?? (() => json({ data: { changed: 0 } }));
  if (method === "POST" && tail?.endsWith("/read"))
    return api.markRead ?? (() => json({ data: { changed: 1 } }));
  return undefined;
}

export const PORTAL_CONTACTS = [
  {
    id: "0190a000-0000-7000-8000-0000000000e1",
    email: "client@example.test",
    display_name: "Client One",
    locale: "en",
    status: "active",
    created_at: "2026-11-20T10:00:00.000Z",
    needed_in_steps: [],
  },
];
const GRANT_BASE = {
  portal_contact_id: PORTAL_CONTACTS[0]?.id,
  contact_email: "client@example.test",
  scope: "workspace_review_scope",
  expires_at: "2099-12-01T10:00:00.000Z",
  created_at: "2026-11-21T10:00:00.000Z",
  handed: false,
  stopped: false,
};
export const HANDED_URL = `https://app.example.test/review#token=${"h".repeat(43)}`;
export const SHARE_URL = `https://app.example.test/share/calendar#token=${"c".repeat(43)}`;
export const PORTAL_GRANTS = [
  { ...GRANT_BASE, id: "g-opened", revoked_at: null, token_consumed_at: "2026-11-22T10:00:00.000Z" },
  { ...GRANT_BASE, id: "g-unused", revoked_at: null, token_consumed_at: null },
  { ...GRANT_BASE, id: "g-revoked", revoked_at: "2026-11-23T10:00:00.000Z", token_consumed_at: null },
];

function portalAnswers(api: Api, pathname: string, method: string): Answer | undefined {
  const base = "/api/v1/workspaces/w1/portal";
  const route = pathname.replace(/\/grants\/[^/]+\//, "/grants/*/");
  const answers: Record<string, Answer> = {
    "/api/portal/page:GET": api.portalPage ?? (() => json({ data: { nonce: "nonce-1" } })),
    "/api/portal/open:POST": api.portalOpen ?? (() => json({ data: { state: "opened" } })),
    "/api/portal/new-link:POST": api.portalNewLink ?? (() => json({ data: { state: "sent" } })),
    "/api/portal/session:GET": api.portalSession ?? (() => json({ data: { state: "none" } })),
    [`${base}/contacts:GET`]: api.portalContacts ?? (() => page(PORTAL_CONTACTS)),
    [`${base}/grants:GET`]: api.portalGrants ?? (() => page(PORTAL_GRANTS)),
    [`${base}/contacts:POST`]: api.addContact ?? (() => json({ data: { id: "c-new" } }, 201)),
    [`${base}/grants:POST`]: api.issueGrant ?? (() => json({ data: { id: "g-new" } }, 201)),
    [`${base}/handed-links:GET`]: api.handedLinks ?? (() => json({ data: { enabled: false } })),
    [`${base}/handed-links:PUT`]: api.setHandedLinks ?? (() => json({ data: { enabled: true } })),
    [`${base}/grants/handed:POST`]: api.handGrant ?? (() => json({ data: { url: HANDED_URL } }, 201)),
    [`${base}/grants/*/resend:POST`]: api.resendGrant ?? (() => json({ data: { id: "g-new" } })),
    [`${base}/grants/*/revoke:POST`]: api.revokeGrant ?? (() => json({ data: { id: "g-unused" } })),
  };
  return answers[`${route}:${method}`];
}

// What a client reads through a share link, and what an agency does with the links.
function shareAnswers(api: Api, pathname: string, method: string): Answer | undefined {
  const route = pathname.replace(/\/share-links\/[^/]+\//, "/share-links/*/");
  const links = "/api/v1/workspaces/w1/share-links";
  const answers: Record<string, Answer> = {
    "/api/share/page:GET": api.sharePage ?? (() => json({ data: { nonce: "nonce-1" } })),
    "/api/share/open:POST": api.shareOpen ?? (() => json({ data: { state: "opened" } })),
    "/api/share/branding:GET":
      api.shareBranding ?? (() => json({ data: { product_name: null, colours: null, has_logo: false } })),
    "/api/share/calendar:GET":
      api.shareCalendar ??
      (() => json({ data: { items: [], truncated: false, window: { from: "a", to: "b" } } })),
    "/api/share/preview:GET":
      api.sharePreview ??
      (() => json({ data: { variants: [], can_comment: true, expires_at: "2026-12-30T10:00:00.000Z" } })),
    "/api/share/preview/comment:POST": api.shareComment ?? (() => json({ data: { stored: true } }, 201)),
    "/api/share/connect:GET":
      api.shareConnect ??
      (() =>
        json({
          data: {
            provider: { id: "fixture_oauth", name: "Fixture Network" },
            instance_host: null,
            expires_at: "2026-12-30T10:00:00.000Z",
          },
        })),
    "/api/share/connect/start:POST":
      api.shareConnectStart ??
      (() => json({ data: { authorize_url: "https://provider.example.test/authorize" } })),
    [`${links}:GET`]: api.shareLinks ?? (() => page([])),
    [`${links}:POST`]: api.createShareLink ?? (() => json({ data: { url: SHARE_URL } }, 201)),
    [`${links}/*/revoke:POST`]: api.revokeShareLink ?? (() => json({ data: { id: "s1" } })),
  };
  return answers[`${route}:${method}`];
}

export const DEVICES = [
  {
    id: "s-here",
    createdAt: "2026-11-19T10:00:00.000Z",
    expiresAt: "2026-12-19T10:00:00.000Z",
    userAgent: "Mozilla/5.0 (Windows NT 10.0) Firefox/130.0",
    current: true,
  },
  {
    id: "s-phone",
    createdAt: "2026-11-18T08:00:00.000Z",
    expiresAt: "2026-12-18T08:00:00.000Z",
    userAgent: "Mozilla/5.0 (iPhone) Safari/604.1",
    current: false,
  },
  {
    id: "s-old",
    createdAt: "2026-11-01T08:00:00.000Z",
    expiresAt: "2026-12-01T08:00:00.000Z",
    userAgent: null,
    current: false,
  },
];

export const NEW_ORG = "0190a000-0000-7000-8000-0000000000a1";
export const NEW_WORKSPACE = "0190a000-0000-7000-8000-0000000000b1";

export const PROFILE = {
  id: "w1",
  organization_id: "o1",
  name: "Acme One",
  slug: "acme-one",
  colour: null,
  default_tz: "Africa/Cairo",
  lateness_tolerance_minutes: 120,
};

function settingsAnswers(api: Api): Record<string, Answer> {
  return {
    "/api/v1/workspaces/w1": api.workspaceProfile ?? (() => json({ data: PROFILE })),
    "/api/v1/workspaces/w1:PATCH": api.patchWorkspace ?? (() => json({ data: PROFILE })),
    "/api/v1/workspaces/w1/entitlements":
      api.entitlements ??
      (() => json({ data: { workspaces: { kind: "unlimited" }, members: { kind: "unlimited" } } })),
  };
}

function onboardingAnswers(api: Api): Record<string, Answer> {
  return {
    "/api/v1/organizations:POST":
      api.createOrganization ??
      (() => json({ data: { id: NEW_ORG, name: "New Org", slug: "o-new", type: "agency" } }, 201)),
    "/api/v1/workspaces:POST":
      api.createWorkspace ??
      (() =>
        json(
          {
            data: {
              id: NEW_WORKSPACE,
              organization_id: NEW_ORG,
              name: "New Client",
              slug: "new-client",
              colour: null,
              default_tz: "UTC",
            },
          },
          201,
        )),
  };
}

function securityAnswers(api: Api): Record<string, Answer> {
  return {
    ...onboardingAnswers(api),
    ...settingsAnswers(api),
    "/api/auth/sessions": api.sessions ?? (() => json({ data: DEVICES })),
    "/api/auth/sessions/revoke": api.revokeSession ?? (() => json({ data: { revoked: true } })),
    "/api/auth/sessions/revoke-others": api.revokeOthers ?? (() => json({ data: { revoked: true } })),
    "/api/auth/change-password": api.changePassword ?? (() => json({ user: USER })),
    "/api/auth/two-factor/status":
      api.twoFactorStatus ?? (() => json({ data: { enabled: false, recovery_codes_left: null } })),
    "/api/auth/two-factor/generate-backup-codes":
      api.generateCodes ?? (() => json({ status: true, backupCodes: [] })),
    "/api/auth/email-change": api.emailChange ?? (() => json({ status: true })),
    "/api/auth/email-change/confirm": api.emailChangeConfirm ?? (() => json({ status: true })),
    "/api/auth/admin-link": api.adminLink ?? (() => json({ status: true })),
  };
}

export const USER = { id: "u1", name: "Person Sample", email: "person@example.test", emailVerified: true };
// A live invitation as the page reads it before anyone joins.
export const PEEKED = {
  state: "live",
  email: "invited@example.test",
  name: "Client Desk",
  role: "editor",
  company_domain: false,
};
// The server's answer to a second-factor code has no id in its user.
const CHALLENGE_USER = { name: USER.name, email: USER.email, emailVerified: true };

function moreAnswers(api: Api): Record<string, Answer> {
  return {
    "/api/auth/two-factor/enable":
      api.enable ?? (() => json({ method: "totp", totpURI: "", backupCodes: [] })),
    "/api/v1/invitations": () => json({ data: [] }),
    "/api/v1/invitations/accept":
      api.acceptInvitation ??
      (() => json({ data: { workspace_id: "0190a000-0000-7000-8000-000000000001" } })),
    "/api/auth/invite/peek": api.peekInvitation ?? (() => json({ data: PEEKED })),
    "/api/auth/invite/join": api.joinInvitation ?? (() => json({ status: true })),
    "/api/auth/profile": api.profile ?? (() => json({ data: { name: "Person Sample" } })),
    "/api/v1/me/avatar:PUT":
      api.putPicture ?? (() => json({ data: { avatar_at: "2026-11-26T10:00:00.000Z" } })),
    "/api/v1/me/avatar:DELETE": api.deletePicture ?? (() => new Response(null, { status: 204 })),
    "/api/v1/instance/signup":
      api.signUpMode ?? (() => json({ data: { open: true, admin: true, mail: true } })),
    "/api/auth/sign-up/email":
      api.signUp ?? (() => json({ user: { name: "T", email: "new@example.test", emailVerified: false } })),
    // The verify route answers in our envelope; the reset routes are library answers, bare.
    "/api/auth/verify-email": api.verifyEmail ?? (() => json({ data: { verified: true } })),
    "/api/auth/sign-in/magic-link": api.magicLink ?? (() => json({ status: true })),
    "/api/auth/magic-link/confirm":
      api.magicConfirm ??
      (() => json({ user: { id: "u-1", name: "T", email: "t@example.test", emailVerified: true } })),
    "/api/auth/request-password-reset": api.requestReset ?? (() => json({ status: true })),
    "/api/auth/reset-password": api.resetPassword ?? (() => json({ status: true })),
  };
}

export const adminSocialRows = (configured: string[]) =>
  ["google", "github"].map((id) => ({
    id,
    configured: configured.includes(id),
    redirect_uri: `https://app.example.test/api/auth/callback/${id}`,
  }));

// The person's own export and erasure, and the colours of the first workspace.
function accountDataAnswers(api: Api): Record<string, Answer> {
  const brand = "/api/v1/workspaces/w1/branding";
  return {
    "/api/v1/me/exports:GET": api.myExport ?? (() => json({ data: null })),
    "/api/v1/me/exports:POST":
      api.requestMyExport ?? (() => json({ data: { id: "e1", state: "queued" } }, 201)),
    "/api/v1/me/erasure:POST": api.eraseMe ?? (() => json({ data: { id: "r1", state: "queued" } }, 201)),
    [`${brand}:GET`]: api.brand ?? (() => json({ data: { colours: null, logo_media_id: null } })),
    [`${brand}:PUT`]: api.saveBrand ?? (() => json({ data: { saved: true } })),
  };
}

// The social routes answer bare, like the library's; the admin write is in our envelope.
function socialAnswers(api: Api): Record<string, Answer> {
  const toProvider = () => json({ url: "https://accounts.example.test/auth" });
  const configured = () => json({ data: { configured: true } });
  return {
    "/api/auth/social/providers": api.socialProviders ?? (() => json([])),
    "/api/v1/admin/social-providers:GET": api.adminSocial ?? (() => json({ data: adminSocialRows([]) })),
    "/api/auth/social/accounts": api.socialAccounts ?? (() => json({ accounts: [], can_unlink: false })),
    "/api/auth/social/start": api.socialStart ?? toProvider,
    "/api/auth/social/link": api.socialLink ?? toProvider,
    "/api/auth/social/unlink": api.socialUnlink ?? (() => json({ status: true })),
    "/api/auth/sso/discover": api.ssoDiscover ?? (() => json({ sso: false })),
    "/api/auth/sso/start": api.ssoStart ?? (() => json({ url: "https://idp.example.test/authorize" })),
    "/api/v1/admin/social-providers/google:PUT": api.setSocial ?? configured,
    "/api/v1/admin/social-providers/github:PUT": api.setSocial ?? configured,
  };
}

// The clients table of an organization answers with no rows unless a test says otherwise, so the start page's landing on
// All clients is not sent back to the workspace by a read the test never meant to refuse.
const ALL_CLIENTS_READ = /^\/api\/v1\/organizations\/[^/]+\/all-clients$/;

export function stubApi(api: Api = {}) {
  const answers: Record<string, Answer> = {
    "/api/auth/get-session": api.session ?? (() => json(SESSION)),
    "/api/v1/organizations": api.organizations ?? (() => page(ORGS)),
    "/api/v1/workspaces": withCodes(api.workspaces ?? (() => page(WORKSPACES))),
    "/api/auth/sign-out": api.signOut ?? (() => json({ success: true })),
    "/api/v1/me/locale": api.saveLocale ?? (() => json({ data: { locale: "en" } })),
    // The library-forwarded answers are bare: no `{data}` envelope.
    "/api/auth/sign-in/email": api.signIn ?? (() => json({ user: USER })),
    "/api/auth/two-factor/verify-totp": api.verifyTotp ?? (() => json({ user: CHALLENGE_USER })),
    "/api/auth/two-factor/verify-backup-code": api.verifyBackupCode ?? (() => json({ user: CHALLENGE_USER })),
    "/api/auth/verify-password": api.verifyPassword ?? (() => json({ status: true })),
    "/api/auth/send-verification-email": api.resend ?? (() => json({ status: true })),
    "/api/auth/choose-password": api.choosePassword ?? (() => json({ status: true })),
    ...moreAnswers(api),
    ...socialAnswers(api),
    ...accountDataAnswers(api),
    ...securityAnswers(api),
  };
  const stub = vi.fn((path: string, init?: RequestInit) => {
    const url = new URL(path, "http://same-origin.invalid");
    const { pathname } = url;
    // A create call to a path that also lists (organizations, workspaces) has its own `<path>:POST` answer.
    const method = init?.method ?? "GET";
    const answer =
      answers[`${pathname}:${method}`] ??
      answers[pathname] ??
      membersAnswers(api, pathname, method) ??
      organizationAnswers(api, pathname, method) ??
      noticeAnswers(api, pathname, method) ??
      portalAnswers(api, pathname, method) ??
      shareAnswers(api, pathname, method) ??
      channelAnswers(api, pathname, method) ??
      archiveAnswers(api, pathname, method) ??
      lifecycleAnswers(api, pathname, method) ??
      contextAnswers(api, { url, method, init }) ??
      hubAnswers(api, url, method, init?.body) ??
      adminAnswers(api, pathname, method) ??
      (method === "GET" && ALL_CLIENTS_READ.test(pathname) ? () => page([]) : undefined);
    return Promise.resolve(answer ? answer() : refusal("not_found", 404));
  });
  vi.stubGlobal("fetch", stub);
  return stub;
}

export const SESSION = {
  data: {
    // Far ahead, so no test meets the "your session is ending" dialog because the calendar date passed.
    session: { id: "s1", expiresAt: "2099-12-01T00:00:00Z" },
    user: {
      id: "u1",
      name: "Person Sample",
      email: "person@example.test",
      emailVerified: true,
      avatarAt: null,
    },
  },
};

let root: Root | undefined;

export async function openApp(path: string, locale: "en" | "ar" = "en", state?: unknown) {
  i18n.load(locale, catalogs[`../../src/messages/${locale}.po`]?.messages ?? {});
  i18n.activate(locale);
  const router = createMemoryRouter(routes, {
    initialEntries: [state === undefined ? path : { pathname: path, state }],
  });
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => {
    root?.render(createElement(I18nProvider, { i18n }, createElement(RouterProvider, { router })));
    await routerReady(router);
  });
  shown = { router, tree: routes };
  await settle();
  return { router, host };
}

const stillLazy = (router: DataRouter) =>
  router.state.matches.some((match) => match.route.lazy !== undefined);

/**
 * A page route loads its code first, so its match is ready a moment after the first render. This waits for code only,
 * never for a loader (a test may hold one on purpose): the matched routes', then whatever their loaders are still
 * importing, such as a language's words. It starts no timer of its own and Vitest's wait uses the real one, so a test
 * with fake timers keeps its clock.
 */
export async function routerReady(router: DataRouter) {
  // The router reports a failed load itself; this only waits for it.
  await Promise.allSettled(
    router.state.matches.map((match) =>
      typeof match.route.lazy === "function" ? (match.route.lazy as () => Promise<unknown>)() : undefined,
    ),
  );
  for (let turn = 0; turn < 50 && stillLazy(router); turn += 1) await Promise.resolve();
  await vi.dynamicImportSettled();
}

export async function mountRouted(routeObjects: RouteObject[], path: string, locale: "en" | "ar" = "en") {
  i18n.load(locale, catalogs[`../../src/messages/${locale}.po`]?.messages ?? {});
  i18n.activate(locale);
  const router = createMemoryRouter(routeObjects, { initialEntries: [path] });
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => {
    root?.render(createElement(I18nProvider, { i18n }, createElement(RouterProvider, { router })));
    await routerReady(router);
  });
  shown = { router, tree: routeObjects };
  await settle();
  return { router, host };
}

export function mount(element: React.ReactElement, locale: "en" | "ar" = "en") {
  i18n.load(locale, catalogs[`../../src/messages/${locale}.po`]?.messages ?? {});
  i18n.activate(locale);
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  act(() => root?.render(createElement(I18nProvider, { i18n }, element)));
  return host;
}

/** From here the screens are drawn as on a phone; `vi.restoreAllMocks` ends it. */
export function onPhone() {
  vi.spyOn(window, "matchMedia").mockImplementation(
    (query) =>
      ({
        matches: query === PHONE,
        media: query,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      }) as never,
  );
}

export function closeApp() {
  act(() => root?.unmount());
  root = undefined;
  shown = undefined;
  document.body.replaceChildren();
  // A screen in Arabic sets these on the document, and the next test must not start from them.
  document.documentElement.removeAttribute("lang");
  document.documentElement.removeAttribute("dir");
  localStorage.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
}

export const WORKSPACE_KEY = "shoutory.workspace";

/** The example each named field shows while it is empty, in the order asked; undefined where there is no such field. */
export const placeholdersOf = (host: ParentNode, names: readonly string[]) =>
  names.map(
    (name) =>
      host.querySelector<HTMLInputElement>(`input[name="${name}"], input[data-testid="${name}"]`)
        ?.placeholder,
  );

export function byText<T extends Element = HTMLElement>(host: ParentNode, selector: string, text: string) {
  const found = [...host.querySelectorAll<T>(selector)].find((element) =>
    element.textContent?.includes(text),
  );
  if (!found) throw new Error(`no ${selector} with the text "${text}"`);
  return found;
}

export function combobox(host: ParentNode, name: string) {
  const input = [...host.querySelectorAll<HTMLInputElement>('input[role="combobox"]')].find((element) => {
    const label = (element.getAttribute("aria-labelledby") ?? "")
      .split(" ")
      .map((id) => document.getElementById(id));
    return label.some((node) => node?.textContent?.includes(name));
  });
  if (!input) throw new Error(`no combobox named "${name}"`);
  return input;
}

/** Types into an input the way a user does, so React sees the change. */
export function type(input: HTMLInputElement, text: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  act(() => {
    input.focus();
    setter?.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

export const press = (element: Element, key: string, modifiers: KeyboardEventInit = {}) =>
  act(() => {
    element.dispatchEvent(
      new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...modifiers }),
    );
    element.dispatchEvent(new KeyboardEvent("keyup", { key, bubbles: true, cancelable: true, ...modifiers }));
  });

export const click = (element: HTMLElement) => act(() => element.click());

/** The control with this test id, after opening the menu of the card that holds it where it is not in sight. */
export async function reveal(testId: string): Promise<HTMLElement> {
  const shown = () => document.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
  for (const opener of document.querySelectorAll<HTMLElement>('[data-testid="action-menu"]')) {
    if (shown()) break;
    await click(opener);
    await settle();
    if (!shown()) press(document.activeElement ?? document.body, "Escape");
  }
  return shown() as HTMLElement;
}

/** Opens the switcher's list and answers the words of what it offers. */
export async function openSwitcher(): Promise<(string | null)[]> {
  await click(document.querySelector('header [data-testid="switcher-workspace"]') as HTMLElement);
  await settle();
  return [...document.querySelectorAll('[role="option"]')].map((option) => option.textContent);
}

/** The switcher's entry of an organization page, by its key; `null` where it is not offered. */
export const switcherPage = (key: string) =>
  document.querySelector<HTMLElement>(`[data-testid="switch-${key}"]`);

/** Opens the account menu. */
export async function openAccount(): Promise<void> {
  click(document.querySelector('[data-testid="account-menu"]') as HTMLElement);
  await settle();
  if (!document.querySelector('[role="dialog"]')) throw new Error("the account menu did not open");
}

/** The workspaces with `w1` held by that role, and the writing features on for it or not. */
export const roleOf = (role: string, writing = false) =>
  pageOf(
    WORKSPACES.map((workspace) =>
      workspace.id === "w1" ? { ...workspace, role, ai_writing: writing } : workspace,
    ),
  );

export function rowOf(host: ParentNode, text: string) {
  const row = [...host.querySelectorAll<HTMLElement>("tr")].find((candidate) =>
    candidate.textContent?.includes(text),
  );
  if (!row) throw new Error(`no row with the text "${text}"`);
  return row;
}

export function selectTrigger(scope: ParentNode, label: string) {
  const trigger = [...scope.querySelectorAll<HTMLElement>('button[aria-haspopup="listbox"]')].find((button) =>
    (button.getAttribute("aria-labelledby") ?? "")
      .split(" ")
      .some((id) => document.getElementById(id)?.textContent?.includes(label)),
  );
  if (!trigger) throw new Error(`no Select labelled "${label}"`);
  return trigger;
}

export const optionTexts = () =>
  [...document.body.querySelectorAll('[role="option"]')].map((option) => option.textContent);

export function pick(scope: ParentNode, label: string, option: string) {
  click(selectTrigger(scope, label));
  const found = [...document.body.querySelectorAll<HTMLElement>('[role="option"]')].find(
    (candidate) => candidate.textContent === option,
  );
  if (!found) throw new Error(`no option "${option}"`);
  click(found);
}

export async function openMembers(role: string, api: Api = {}, locale: "en" | "ar" = "en") {
  const stub = stubApi({ workspaces: roleOf(role), members: pageOf(membersFor(role)), ...api });
  const opened = await openApp("/w/w1/settings/members", locale);
  return { stub, ...opened };
}

export async function openAdmin(path: string, api: Api = {}, locale: "en" | "ar" = "en") {
  const stub = stubApi({ admin: () => json({ data: { admin: true } }), ...api });
  const opened = await openApp(path, locale);
  return { stub, ...opened };
}

export function needsPassword(key: keyof Api, ok: () => Response): Api {
  let verified = false;
  return {
    [key]: () => (verified ? ok() : refusal("step_up_required", 403)),
    verifyPassword: () => {
      verified = true;
      return json({ status: true });
    },
  };
}

/** The same as `needsPassword` for a call that has its answer under `lifecycle`. */
export function needsPasswordFor(key: LifecycleKey, ok: () => Response): Api {
  let verified = false;
  return {
    lifecycle: { [key]: () => (verified ? ok() : refusal("step_up_required", 403)) },
    verifyPassword: () => {
      verified = true;
      return json({ status: true });
    },
  };
}

/**
 * The field the step-up dialog asks in. Its code loads when the first step-up is asked for, so it shows a moment after
 * the press, which `settle` does not wait for.
 */
export const stepUpField = (name: "password" | "code" = "password") =>
  vi.waitFor(() => {
    const found = document.querySelector<HTMLInputElement>(`[role="dialog"] input[name="${name}"]`);
    if (!found) throw new Error("no step-up dialog is open");
    return found;
  });

export async function confirmPassword() {
  const field = await stepUpField();
  type(field, "correct horse battery 7");
  click(byText(document.body, '[role="dialog"] button', "Confirm"));
  await settle();
}

export const callsTo = (stub: ReturnType<typeof stubApi>, method: string, part: string) =>
  stub.mock.calls.filter(([url, init]) => url.includes(part) && (init?.method ?? "GET") === method);
