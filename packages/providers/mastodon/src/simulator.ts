import { randomBytes } from "node:crypto";
import type {
  MatrixFault,
  MatrixOperation,
  StoredPost,
} from "@shoutory/provider-sdk/conformance/fault-matrix";
import { pkceMatches } from "@shoutory/testkit/simulator/auth";
import {
  type Handler,
  type SimReply,
  type Simulator,
  startSimulator,
} from "@shoutory/testkit/simulator/server";
import { accountBody, discoveryExtras, instanceAnswer, statusAnswer } from "./simulator-answers.js";

// A Mastodon instance as docs.joinmastodon.org documents it, every route with the page it is built from (all read
// 2026-11-24): `methods/apps` (POST /api/v1/apps answers client_id and client_secret, 422 on bad input), `spec/oauth`
// (the discovery document at /.well-known/oauth-authorization-server with `code_challenge_methods_supported`, the
// authorization route, PKCE S256 from 4.3.0), `methods/oauth` (POST /oauth/token answers 401 `invalid_client` for a client
// it does not know), `methods/accounts` (GET /api/v1/accounts/verify_credentials answers 401 for a bad token) and
// `methods/instance` (GET /api/v2/instance, `configuration.statuses` and `configuration.media_attachments`),
// `entities/Instance` (`thumbnail.versions`) and `entities/Rule` (`translations` keyed by locale), both read
// 2026-12-29, and
// `methods/statuses` (POST /api/v1/statuses answers the Status, takes `Idempotency-Key` and keeps it for up to 1 hour,
// 401 `{"error":"The access token is invalid"}`, 422 `{"error":"Validation failed: ..."}`; GET /api/v1/statuses/:id
// answers the Status; DELETE /api/v1/statuses/:id answers the Status with its `text`). A real instance answered a gone
// status 404 `{"error":"Record not found"}` to a delete and `{"error":"Not Found"}` to a read (version 5.0.4, 2026-12-29).

interface Limits {
  readonly maxCharacters: number;
  readonly reservedPerUrl: number;
  readonly maxMedia: number;
  readonly imageSizeLimit: number;
  readonly videoSizeLimit: number;
  readonly descriptionLimit: number;
  readonly imageMatrixLimit: number;
  readonly videoMatrixLimit: number;
}

export interface UploadedMedium {
  readonly id: string;
  readonly mime: string;
  readonly description: string | null;
  readonly bytes: Buffer;
}

export interface SimulatorSettings {
  readonly discovery?: "ok" | "missing" | "no_s256" | "foreign_endpoints";
  readonly verify?: "ok" | "revoked" | "forbidden" | "stub" | "not_json";
  /** A null leaves the field out of the instance answer. */
  readonly limits?: { readonly [K in keyof Limits]?: number | null };
  /** The version the instance answer states; a null leaves it out. */
  readonly version?: string | null;
  /** How many reads of a video answer 206 before it is ready (200). */
  readonly processingPolls?: number;
}

export interface MastodonSimulatorOptions {
  readonly now: () => Date;
}

export interface MastodonSimulator extends Simulator {
  readonly apps: readonly { readonly clientId: string; readonly clientSecret: string }[];
  readonly tokens: readonly string[];
  /** Every access token the simulator ever issued, also the revoked ones, for the secret scan of a run. */
  readonly issued: readonly string[];
  /** The tokens of an app itself, which act for no account. */
  readonly appTokens: readonly string[];
  reset(settings?: SimulatorSettings): void;
  revokeApps(): void;
  issueToken(): string;
  arm(operation: MatrixOperation | "upload" | "poll", fault: MatrixFault): void;
  /** The accounts `GET /api/v1/accounts/search` finds among. */
  seedDirectory(accounts: readonly DirectoryAccount[]): void;
  stored(): readonly StoredPost[];
  media(): readonly UploadedMedium[];
}

const DEFAULT_LIMITS: Limits = {
  maxCharacters: 500,
  reservedPerUrl: 23,
  maxMedia: 4,
  imageSizeLimit: 10_485_760,
  videoSizeLimit: 41_943_040,
  descriptionLimit: 1500,
  // The example values of the instance page (docs.joinmastodon.org/methods/instance/).
  imageMatrixLimit: 33_177_600,
  videoMatrixLimit: 8_294_400,
};
// The types the instance page lists in its example answer (docs.joinmastodon.org/methods/instance/, read 2026-11-27).
const SUPPORTED_MIME_TYPES = [
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
  "video/mp4",
  "video/webm",
];
const CODE_TTL_MS = 60_000;

interface App {
  readonly clientId: string;
  readonly clientSecret: string;
}
interface Grant {
  readonly clientId: string;
  readonly redirectUri: string;
  readonly challenge: string;
  readonly expiresAt: number;
}

const formOf = (body: Buffer) => Object.fromEntries(new URLSearchParams(body.toString("utf8")));
const fail = (status: number, error: string, description?: string): SimReply => ({
  status,
  body: description === undefined ? { error } : { error, error_description: description },
});

/** A stored status with the ids of its media, where it has any. */
type SimStatus = StoredPost & { readonly mediaIds?: unknown };

interface State {
  readonly now: () => Date;
  apps: App[];
  tokens: string[];
  issued: string[];
  appTokens: string[];
  revoked: Set<string>;
  codes: Map<string, Grant>;
  settings: SimulatorSettings;
  statuses: Map<string, SimStatus>;
  /** By status id, what the post was sent with and when it was last edited. */
  visibility: Map<string, string>;
  edited: Map<string, string>;
  keys: Map<string, { id: string; at: number }>;
  uploads: UploadedMedium[];
  reads: Map<string, number>;
  ready: Set<string>;
  directory: readonly DirectoryAccount[];
}

export interface DirectoryAccount {
  readonly id: string;
  readonly username: string;
  readonly acct: string;
  readonly display_name: string;
}

function discovery(state: State, host: string | undefined): SimReply {
  const mode = state.settings.discovery ?? "ok";
  if (mode === "missing") return fail(404, "not_found");
  const base = mode === "foreign_endpoints" ? "https://elsewhere.example.test" : `http://${host}`;
  return {
    status: 200,
    body: {
      issuer: `http://${host}`,
      authorization_endpoint: `${base}/oauth/authorize`,
      token_endpoint: `${base}/oauth/token`,
      revocation_endpoint: `${base}/oauth/revoke`,
      ...discoveryExtras(`http://${host}`),
      code_challenge_methods_supported: mode === "no_s256" ? ["plain"] : ["S256"],
    },
  };
}

const registerApp =
  (state: State): Handler =>
  (request) => {
    const fields = formOf(request.body);
    if (!fields.client_name || !fields.redirect_uris) {
      return fail(422, "Validation failed: Name can't be blank, Redirect URI can't be blank");
    }
    const app = {
      clientId: `client-${state.apps.length + 1}-${randomBytes(6).toString("hex")}`,
      clientSecret: randomBytes(24).toString("base64url"),
    };
    state.apps.push(app);
    return {
      status: 200,
      body: {
        id: String(state.apps.length),
        name: fields.client_name,
        website: null,
        scopes: (fields.scopes ?? "read").split(" "),
        redirect_uris: [fields.redirect_uris],
        redirect_uri: fields.redirect_uris,
        client_id: app.clientId,
        client_secret: app.clientSecret,
        client_secret_expires_at: 0,
      },
    };
  };

const authorize =
  (state: State): Handler =>
  (request) => {
    const query = Object.fromEntries(request.query);
    const valid =
      query.response_type === "code" &&
      query.code_challenge_method === "S256" &&
      query.client_id !== undefined &&
      query.redirect_uri !== undefined &&
      URL.canParse(query.redirect_uri);
    if (!valid || query.client_id === undefined || query.redirect_uri === undefined) {
      return fail(400, "invalid_request");
    }
    if (!knows(state, query.client_id)) return UNKNOWN_APP_PAGE;
    const code = `code-${randomBytes(8).toString("hex")}`;
    state.codes.set(code, {
      clientId: query.client_id,
      redirectUri: query.redirect_uri,
      challenge: query.code_challenge ?? "",
      expiresAt: state.now().getTime() + CODE_TTL_MS,
    });
    const location = new URL(query.redirect_uri);
    location.searchParams.set("code", code);
    if (query.state !== undefined) location.searchParams.set("state", query.state);
    return { status: 302, headers: { location: location.href } };
  };

const INVALID_CLIENT =
  "Client authentication failed due to unknown client, no client authentication included, or unsupported authentication method.";

// A token of the app itself: it acts for no account, so it is kept apart from the accounts' tokens.
function appToken(state: State, scope: string | undefined) {
  const access = `app-token-${randomBytes(24).toString("base64url")}`;
  state.appTokens.push(access);
  state.issued.push(access);
  return {
    status: 200,
    body: {
      access_token: access,
      token_type: "Bearer",
      scope: scope ?? "read",
      created_at: Math.floor(state.now().getTime() / 1000),
    },
  };
}

// The instance's own page for a client id it does not know; nothing is sent back to the app.
const UNKNOWN_APP_PAGE = {
  status: 401,
  headers: { "content-type": "text/html; charset=utf-8" },
  body: `<!doctype html><title>An error has occurred</title><p>${INVALID_CLIENT}</p>`,
};

const knows = (state: State, clientId: string) =>
  !state.revoked.has(clientId) && state.apps.some((app) => app.clientId === clientId);

const token =
  (state: State): Handler =>
  (request) => {
    const fields = formOf(request.body);
    const app = state.apps.find((candidate) => candidate.clientId === fields.client_id);
    if (!app || state.revoked.has(app.clientId) || app.clientSecret !== fields.client_secret) {
      return fail(401, "invalid_client", INVALID_CLIENT);
    }
    if (fields.grant_type === "client_credentials") return appToken(state, fields.scope);
    const grant = state.codes.get(fields.code ?? "");
    state.codes.delete(fields.code ?? "");
    const usable =
      grant !== undefined &&
      grant.expiresAt > state.now().getTime() &&
      grant.clientId === app.clientId &&
      grant.redirectUri === fields.redirect_uri &&
      pkceMatches(fields.code_verifier ?? "", grant.challenge);
    if (!usable) return fail(400, "invalid_grant");
    const access = issue(state);
    return {
      status: 200,
      body: {
        access_token: access,
        token_type: "Bearer",
        scope: fields.scope ?? "read",
        created_at: Math.floor(state.now().getTime() / 1000),
      },
    };
  };

// https://docs.joinmastodon.org/methods/oauth/ (read 2026-11-27): 200 with an empty object once the token is ended, 403
// when the client or its secret is not the one the token was issued to.
const revokeToken =
  (state: State): Handler =>
  (request) => {
    const fields = formOf(request.body);
    const app = state.apps.find((candidate) => candidate.clientId === fields.client_id);
    if (!app || app.clientSecret !== fields.client_secret) return fail(403, "unauthorized_client");
    state.tokens = state.tokens.filter((held) => held !== fields.token);
    return { status: 200, body: {} };
  };

function issue(state: State): string {
  const access = `token-${randomBytes(24).toString("base64url")}`;
  state.tokens.push(access);
  state.issued.push(access);
  return access;
}

const verifyCredentials =
  (state: State): Handler =>
  (request) => {
    const mode = state.settings.verify ?? "ok";
    if (mode === "revoked") return fail(401, "The access token is invalid");
    if (mode === "forbidden") return fail(403, "This action is not allowed");
    if (mode === "stub") return { status: 200, body: {} };
    if (mode === "not_json")
      return { status: 200, headers: { "content-type": "text/html" }, body: "<html>stub</html>" };
    const held = (request.headers.authorization ?? "").replace(/^Bearer /, "");
    return state.tokens.includes(held)
      ? { status: 200, body: accountBody }
      : fail(401, "The access token is invalid");
  };

// https://docs.joinmastodon.org/methods/accounts/ (read 2026-12-02): `q` matches the username or the display name, `limit`
// defaults to 40 and is at most 80, and the answer is an array of accounts.
const searchAccounts =
  (state: State): Handler =>
  (request) => {
    const refused = refusedToken(state, request);
    if (refused) return refused;
    const query = (request.query.get("q") ?? "").toLowerCase();
    if (query === "") return fail(422, "Validation failed: q is required");
    const limit = Math.min(Number(request.query.get("limit") ?? 40) || 40, 80);
    const found = state.directory.filter(
      (one) => one.username.toLowerCase().includes(query) || one.display_name.toLowerCase().includes(query),
    );
    return { status: 200, body: found.slice(0, limit) };
  };

const instance =
  (state: State): Handler =>
  (request) => {
    const limits = { ...DEFAULT_LIMITS, ...state.settings.limits };
    const { described, configuration } = instanceAnswer(request.headers.host);
    return {
      status: 200,
      body: {
        ...described,
        version: state.settings.version === undefined ? "4.3.0" : (state.settings.version ?? undefined),
        configuration: {
          ...configuration,
          statuses: {
            max_characters: limits.maxCharacters ?? undefined,
            max_media_attachments: limits.maxMedia ?? undefined,
            characters_reserved_per_url: limits.reservedPerUrl ?? undefined,
          },
          media_attachments: {
            supported_mime_types: SUPPORTED_MIME_TYPES,
            image_size_limit: limits.imageSizeLimit ?? undefined,
            video_size_limit: limits.videoSizeLimit ?? undefined,
            description_limit: limits.descriptionLimit ?? undefined,
            image_matrix_limit: limits.imageMatrixLimit ?? undefined,
            video_matrix_limit: limits.videoMatrixLimit ?? undefined,
            video_frame_rate_limit: 120,
          },
        },
      },
    };
  };

const INVALID_TOKEN = "The access token is invalid";
const NOT_FOUND = "Record not found";
// What a read of a status that cannot be seen answers.
const NOT_SEEN = "Not Found";
// An Idempotency-Key is kept for up to one hour (methods/statuses, accessed 2026-11-24).
const KEY_WINDOW_MS = 3_600_000;

function refusedToken(
  state: State,
  request: { headers: Readonly<Record<string, string>> },
): SimReply | undefined {
  const header = request.headers.authorization;
  if (header === undefined) return fail(401, INVALID_TOKEN);
  return state.tokens.includes(header.replace(/^Bearer /, "")) ? undefined : fail(401, INVALID_TOKEN);
}

// `media_attachments` of a Status lists each medium with its alt text (docs.joinmastodon.org/entities/Status/).
const attachmentsOf = (state: State, post: SimStatus) =>
  ((post.mediaIds ?? []) as string[]).map((id) => ({
    id,
    type: "image",
    description: state.uploads.find((medium) => medium.id === id)?.description ?? null,
  }));

const visibilityOf = (state: State, id: string) => state.visibility.get(id) ?? "public";

function statusBody(
  state: State,
  post: SimStatus,
  host: string | undefined,
  holds: "content" | "text" = "content",
) {
  const answer = {
    id: post.externalId,
    text: post.text,
    replyToId: post.replyToExternalId,
    visibility: visibilityOf(state, post.externalId),
    editedAt: state.edited.get(post.externalId) ?? null,
    media: attachmentsOf(state, post),
    host,
  };
  return statusAnswer(answer, holds);
}

const jsonOrForm = (body: Buffer): Record<string, unknown> => {
  const text = body.toString("utf8");
  if (text.startsWith("{")) {
    try {
      return JSON.parse(text) as Record<string, unknown>;
    } catch (error) {
      if (error instanceof SyntaxError) return {};
      throw error;
    }
  }
  return formOf(body);
};

// Measured on version 5.0.4 (2026-12-29): the same key at once answered the same status with 200, and 63 minutes later
// it made a second one (docs.joinmastodon.org/methods/statuses: kept "for up to 1 hour").
function keptFor(state: State, key: string | undefined): StoredPost | undefined {
  const kept = key === undefined ? undefined : state.keys.get(key);
  if (!kept || state.now().getTime() - kept.at >= KEY_WINDOW_MS) return undefined;
  return state.statuses.get(kept.id);
}

// VERIFY: a status that names a medium still being processed is refused (Mixpost issue 146); every video is still
// processing here until a poll marks it ready.
function namesProcessingMedium(state: State, mediaIds: unknown): boolean {
  const named = Array.isArray(mediaIds) ? mediaIds : [];
  return state.uploads.some(
    (medium) => medium.mime.startsWith("video/") && !state.ready.has(medium.id) && named.includes(medium.id),
  );
}

// GET /api/v1/media/:id (docs.joinmastodon.org/methods/media/, read 2026-11-27): 206 while the medium is still being
// processed, 200 once it is ready, 404 for a medium the account does not have.
const readMedium =
  (state: State): Handler =>
  (request) => {
    const refused = refusedToken(state, request);
    if (refused) return refused;
    const id = request.params.id ?? "";
    const medium = state.uploads.find((candidate) => candidate.id === id);
    if (medium === undefined) return fail(404, NOT_FOUND);
    const reads = (state.reads.get(id) ?? 0) + 1;
    state.reads.set(id, reads);
    const video = medium.mime.startsWith("video/");
    if (video && reads <= (state.settings.processingPolls ?? 0))
      return { status: 206, body: { id, type: "video", url: null } };
    state.ready.add(id);
    return {
      status: 200,
      body: { id, type: video ? "video" : "image", url: `http://${request.headers.host}/media/${id}` },
    };
  };

// The content warning and the files of a status, kept so a journey can see that they were sent.
function sentWith({ spoiler_text: warning, media_ids: media }: Record<string, unknown>) {
  return {
    ...(typeof warning === "string" && warning !== "" ? { spoilerText: warning } : {}),
    ...(Array.isArray(media) && media.length > 0 ? { mediaIds: media } : {}),
  };
}

// A new status with what it was sent with, under its Idempotency-Key.
function keep(state: State, post: SimStatus, visibility: unknown, key: string | undefined): void {
  state.statuses.set(post.externalId, post);
  if (typeof visibility === "string") state.visibility.set(post.externalId, visibility);
  if (key !== undefined) state.keys.set(key, { id: post.externalId, at: state.now().getTime() });
}

const createStatus =
  (state: State): Handler =>
  (request, { effect }) => {
    const refused = refusedToken(state, request);
    if (refused) return refused;
    const fields = jsonOrForm(request.body);
    const text = typeof fields.status === "string" ? fields.status : "";
    if (text === "") return fail(422, "Validation failed: Text can't be blank");
    if (namesProcessingMedium(state, fields.media_ids))
      return fail(422, "Cannot attach files that have not finished processing. Try again in a moment!");
    const key = request.headers["idempotency-key"];
    const known = keptFor(state, key);
    if (known) return { status: 200, body: statusBody(state, known, request.headers.host) };
    const id = `1090000000000${String(state.statuses.size + 1).padStart(5, "0")}${randomBytes(2).toString("hex")}`;
    const reply =
      typeof fields.in_reply_to_id === "string" ? { replyToExternalId: fields.in_reply_to_id } : {};
    const post = { externalId: id, text, ...reply, ...sentWith(fields) };
    keep(state, post, fields.visibility, key);
    effect();
    return { status: 200, body: statusBody(state, post, request.headers.host) };
  };

// A read needs no token unless the status is private; a token that is sent and is not the instance's is refused.
const readStatus =
  (state: State): Handler =>
  (request) => {
    if (request.headers.authorization !== undefined) {
      const refused = refusedToken(state, request);
      if (refused) return refused;
    }
    const post = state.statuses.get(request.params.id ?? "");
    const hidden =
      post !== undefined &&
      request.headers.authorization === undefined &&
      visibilityOf(state, post.externalId) === "private";
    if (post === undefined || hidden) return fail(404, NOT_SEEN);
    return { status: 200, body: statusBody(state, post, request.headers.host) };
  };

// GET /api/v1/statuses/:id/source (docs.joinmastodon.org/methods/statuses/#source, read 2026-11-27) answers the plain
// text and content warning of a status the account owns; this answer carries an empty warning.
const readSource =
  (state: State): Handler =>
  (request) => {
    const refused = refusedToken(state, request);
    if (refused) return refused;
    const post = state.statuses.get(request.params.id ?? "");
    return post
      ? { status: 200, body: { id: post.externalId, text: post.text, spoiler_text: "" } }
      : fail(404, NOT_FOUND);
  };

// The descriptions an edit gives (`media_attributes`) are written to the media it keeps; no other medium is touched.
function describeKept(state: State, keptIds: readonly unknown[], attributes: unknown): void {
  const given = (Array.isArray(attributes) ? attributes : []) as { id: string; description?: string }[];
  for (const { id, description } of given) {
    if (description === undefined || !keptIds.includes(id)) continue;
    state.uploads = state.uploads.map((medium) => (medium.id === id ? { ...medium, description } : medium));
  }
}

// PUT /api/v1/statuses/:id (docs.joinmastodon.org/methods/statuses/, read 2026-11-27): the text of a status the account
// owns is replaced; a missing status is a 404. The visibility is not an edit parameter and is ignored.
// The media set is what `media_ids` names, and nothing when the field is absent: the controller always passes the
// parameter on and the service then replaces the set (mastodon/mastodon `statuses_controller.rb` and
// `update_status_service.rb` on main, read 2026-12-28).
const editStatus =
  (state: State): Handler =>
  (request, { effect }) => {
    const refused = refusedToken(state, request);
    if (refused) return refused;
    const post = state.statuses.get(request.params.id ?? "");
    if (!post) return fail(404, NOT_FOUND);
    const fields = jsonOrForm(request.body);
    const { status, media_ids: ids } = fields;
    if (typeof status !== "string" || status === "")
      return fail(422, "Validation failed: Text can't be blank");
    const { mediaIds: _replaced, ...rest } = post;
    const edited: SimStatus = { ...rest, text: status, ...sentWith({ media_ids: ids }) };
    state.statuses.set(post.externalId, edited);
    state.edited.set(post.externalId, state.now().toISOString());
    const kept = attachmentsOf(state, edited).map(({ id }) => id);
    describeKept(state, kept, fields.media_attributes);
    effect();
    return { status: 200, body: statusBody(state, edited, request.headers.host) };
  };

const deleteStatus =
  (state: State): Handler =>
  (request, { effect }) => {
    const refused = refusedToken(state, request);
    if (refused) return refused;
    const post = state.statuses.get(request.params.id ?? "");
    if (!post) return fail(404, NOT_FOUND);
    state.statuses.delete(post.externalId);
    effect();
    return { status: 200, body: statusBody(state, post, request.headers.host, "text") };
  };

interface Part {
  readonly name: string;
  readonly type: string | undefined;
  readonly bytes: Buffer;
}

// A multipart/form-data body (RFC 7578): parts split on the boundary line, each with its headers, a blank line and the content.
function partsOf(request: { headers: Readonly<Record<string, string>>; body: Buffer }): Part[] {
  const boundary = /boundary=([^;]+)/.exec(request.headers["content-type"] ?? "")?.[1];
  if (boundary === undefined) return [];
  const parts: Part[] = [];
  const marker = Buffer.from(`--${boundary}`);
  let at = request.body.indexOf(marker);
  while (at !== -1) {
    const start = at + marker.length;
    const next = request.body.indexOf(marker, start);
    if (next === -1) break;
    const part = request.body.subarray(start + 2, next - 2);
    const split = part.indexOf("\r\n\r\n");
    const head = part.subarray(0, split).toString("utf8");
    const name = /name="([^"]*)"/.exec(head)?.[1];
    if (name !== undefined)
      parts.push({
        name,
        type: /content-type:\s*(\S+)/i.exec(head)?.[1],
        bytes: Buffer.from(part.subarray(split + 4)),
      });
    at = next;
  }
  return parts;
}

// POST /api/v2/media (docs.joinmastodon.org/methods/media/, read 2026-11-27): the file and its description arrive as
// multipart form fields; an image is ready at once (200) and a video is still being processed (202, no url yet).
function invalidUpload(
  state: State,
  file: Part | undefined,
  description: string | null,
): SimReply | undefined {
  const limits = { ...DEFAULT_LIMITS, ...state.settings.limits };
  const mime = file?.type ?? "";
  const cap =
    (mime.startsWith("video/") ? limits.videoSizeLimit : limits.imageSizeLimit) ?? Number.MAX_SAFE_INTEGER;
  if (file === undefined || !SUPPORTED_MIME_TYPES.includes(mime) || file.bytes.length > cap)
    return fail(422, "Validation failed: File is invalid");
  const longest = limits.descriptionLimit ?? Number.MAX_SAFE_INTEGER;
  return description !== null && [...description].length > longest
    ? fail(422, "Validation failed: Description is too long")
    : undefined;
}

const uploadMedia =
  (state: State): Handler =>
  (request) => {
    const refused = refusedToken(state, request);
    if (refused) return refused;
    const parts = partsOf(request);
    const file = parts.find((part) => part.name === "file");
    const description = parts.find((part) => part.name === "description")?.bytes.toString("utf8") ?? null;
    const invalid = invalidUpload(state, file, description);
    if (invalid || file === undefined) return invalid ?? fail(422, "Validation failed: File is invalid");
    const [id, mime] = [`1100000000000${String(state.uploads.length + 1).padStart(5, "0")}`, file.type ?? ""];
    const video = mime.startsWith("video/");
    state.uploads.push({ id, mime, description, bytes: file.bytes });
    return {
      status: video ? 202 : 200,
      body: {
        id,
        type: video ? "video" : "image",
        url: video ? null : `http://${request.headers.host}/media/${id}`,
        description,
      },
    };
  };

const ROUTES: Readonly<Record<MatrixOperation | "upload" | "poll", string>> = {
  upload: "POST /api/v2/media",
  poll: "GET /api/v1/media/:id",
  commit: "POST /api/v1/statuses",
  readBack: "GET /api/v1/statuses/:id",
  delete: "DELETE /api/v1/statuses/:id",
  edit: "PUT /api/v1/statuses/:id",
};

function answerTo(operation: MatrixOperation | "upload" | "poll", fault: MatrixFault) {
  if (fault.kind !== "respond") return fault;
  const documented: Readonly<Record<number, string>> = {
    401: INVALID_TOKEN,
    404: operation === "readBack" ? NOT_SEEN : NOT_FOUND,
    422: "Validation failed: Text can't be blank",
  };
  return {
    kind: "respond" as const,
    status: fault.status,
    body: {
      error: fault.providerCode ?? documented[fault.status] ?? "Server error",
      ...(fault.echoId === undefined ? {} : { id: fault.echoId }),
    },
    // `Retry-After` is a generic HTTP header the matrix plays, not a Mastodon fact: the rate-limits page documents only the
    // X-RateLimit-* headers (accessed 2026-11-24), which a test arms directly.
    ...(fault.retryAfter === undefined ? {} : { headers: { "retry-after": fault.retryAfter } }),
    ...(fault.afterEffect === undefined ? {} : { afterEffect: fault.afterEffect }),
  };
}

const emptyState = (settings: SimulatorSettings): Omit<State, "now"> => ({
  apps: [],
  tokens: [],
  issued: [],
  appTokens: [],
  revoked: new Set(),
  codes: new Map(),
  settings,
  statuses: new Map(),
  visibility: new Map(),
  edited: new Map(),
  keys: new Map(),
  uploads: [],
  reads: new Map(),
  ready: new Set(),
  directory: [],
});

export async function startMastodonSimulator(options: MastodonSimulatorOptions): Promise<MastodonSimulator> {
  const state: State = { now: options.now, ...emptyState({}) };
  const simulator = await startSimulator({
    "GET /.well-known/oauth-authorization-server": (request) => discovery(state, request.headers.host),
    "POST /api/v1/apps": registerApp(state),
    "GET /oauth/authorize": authorize(state),
    "POST /oauth/token": token(state),
    "POST /oauth/revoke": revokeToken(state),
    "GET /api/v1/accounts/verify_credentials": verifyCredentials(state),
    "GET /api/v1/accounts/search": searchAccounts(state),
    "GET /api/v2/instance": instance(state),
    [ROUTES.upload]: uploadMedia(state),
    [ROUTES.poll]: readMedium(state),
    [ROUTES.commit]: createStatus(state),
    [ROUTES.readBack]: readStatus(state),
    "GET /api/v1/statuses/:id/source": readSource(state),
    [ROUTES.delete]: deleteStatus(state),
    [ROUTES.edit]: editStatus(state),
  });
  return {
    ...simulator,
    get apps(): readonly App[] {
      return state.apps;
    },
    get issued(): readonly string[] {
      return state.issued;
    },
    get tokens(): readonly string[] {
      return state.tokens;
    },
    get appTokens(): readonly string[] {
      return state.appTokens;
    },
    reset(settings: SimulatorSettings = {}): void {
      Object.assign(state, emptyState(settings));
      (simulator.requests as unknown[]).length = 0;
    },
    revokeApps(): void {
      for (const app of state.apps) state.revoked.add(app.clientId);
    },
    issueToken: () => issue(state),
    arm(operation, fault): void {
      // The matrix plays "the post is not there" as a 404 on a delete: here that post is really gone, so the read that
      // follows a 404 on a delete finds it gone too (a test that wants a 404 over a live post arms `faults` directly).
      if (operation === "delete" && fault.kind === "respond" && fault.status === 404) state.statuses.clear();
      simulator.faults.failNext(ROUTES[operation], answerTo(operation, fault));
    },
    seedDirectory(accounts): void {
      state.directory = accounts;
    },
    stored: () => [...state.statuses.values()],
    media: () => state.uploads,
  };
}
