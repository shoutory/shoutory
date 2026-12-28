import { expandScopes, type Scope as KeyScope } from "@shoutory/core/authz/scopes";
import { claimedType, MAX_UPLOAD_BYTES } from "@shoutory/core/media";
import type { StorageDriver } from "@shoutory/core/storage";
import { withKeyScope } from "@shoutory/db/context/scope";
import type { Context } from "hono";
import { z } from "zod";
import { callDefinerRows } from "../../errors/definer-refusal.js";
import { Refusal, toRefusal } from "../../errors/refusal.js";
import {
  type App,
  type AppEnv,
  defineEndpoint,
  defineRoute,
  type Endpoint,
} from "../../http/define-route.js";
import {
  assetOf,
  linkDigest,
  markUploaded,
  originalKey,
  type Scope,
  sizeMismatch,
  storeOriginal,
} from "../../media/shared.js";
import { SAMPLE_BYTES, sniffedType } from "../../storage/sniff.js";

const UPLOAD_PATH = "/api/v1/uploads";
const TOKEN = /^[A-Za-z0-9_-]{32,128}$/;

interface Taken {
  workspace_id: string;
  media_id: string;
  caller_kind: "api_key" | "oauth_client";
  caller_id: string;
  mime: string | null;
  declared_size: string;
  /** What the key or the grant holds now. */
  scopes: KeyScope[] | null;
}

// Every way a link can be unusable answers the one not-found, so a sender learns nothing about a token.
const gone = () => new Refusal("not_found", "no such upload link");

async function take(endpoint: Endpoint, token: string): Promise<Taken> {
  if (!TOKEN.test(token)) throw gone();
  const found = await endpoint.pool.query<Taken>("SELECT * FROM app.media_upload_link_take($1)", [
    linkDigest(endpoint, token),
  ]);
  const row = found.rows[0];
  if (!row) throw gone();
  return row;
}

// The caller's live access is read again now: a link made by a member who has since lost the workspace, or by a key
// or an app that has since lost the scope, opens nothing.
async function stillMayUpload(endpoint: Endpoint, link: Taken) {
  if (!expandScopes(link.scopes ?? []).has("drafts:create")) throw gone();
  const scoped = await withKeyScope(
    endpoint.pool,
    { kind: link.caller_kind, keyId: link.caller_id, scopes: ["drafts:create"] },
    { target: link.workspace_id, permission: "library.edit", write: true },
    (tx, scope) => assetOf(tx, scope.workspaceId, link.media_id),
  );
  if (!scoped.ok) throw gone();
  return scoped.value;
}

function declaredLength(c: Context<AppEnv>): number {
  const text = c.req.header("content-length") ?? "";
  if (!/^\d{1,12}$/.test(text)) throw new Refusal("validation_failed", "content-length is required");
  return Number(text);
}

// A sender that goes quiet this long is dropped, so a slow body cannot hold a connection open.
const IDLE_MS = 15_000;

async function whileSending(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  logger: Endpoint["logger"],
): Promise<Awaited<ReturnType<typeof reader.read>>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const quiet = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      // The refusal settles the race before the cancel ends the stream, so a cut-off body never reads as complete;
      // the cancel is not awaited, since a source that never answers it must not hold the refusal back.
      reject(new Refusal("validation_failed", "the body stopped arriving"));
      reader
        .cancel()
        .catch((error: unknown) => logger.warn({ err: error }, "stalled upload body did not cancel"));
    }, IDLE_MS);
  });
  try {
    return await Promise.race([reader.read(), quiet]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The body, once its first bytes are known to be the type the link was made for; a body of another type is refused
 * before anything is stored. Each later read gives up when the sender goes quiet.
 */
async function checkedBody(
  body: ReadableStream<Uint8Array>,
  claimed: string | undefined,
  logger: Endpoint["logger"],
): Promise<ReadableStream<Uint8Array>> {
  const reader = body.getReader();
  const held: Uint8Array[] = [];
  let size = 0;
  let ended = false;
  while (size < SAMPLE_BYTES && !ended) {
    const next = await whileSending(reader, logger);
    ended = next.done;
    if (next.value !== undefined) {
      held.push(next.value);
      size += next.value.length;
    }
  }
  const sniffed = await sniffedType(Buffer.concat(held).subarray(0, SAMPLE_BYTES));
  if (sniffed === undefined || sniffed !== claimed) {
    void reader.cancel();
    throw new Refusal("unsupported_media_type", "the bytes are not the type the link was made for");
  }
  return new ReadableStream<Uint8Array>({
    pull: async (controller) => {
      const chunk = held.shift();
      if (chunk !== undefined) return controller.enqueue(chunk);
      const next = ended ? { done: true as const } : await whileSending(reader, logger);
      if (next.done || next.value === undefined) return controller.close();
      controller.enqueue(next.value);
    },
    cancel: (reason) => reader.cancel(reason),
  });
}

const SPENT = { link: "spent", next_step: "Ask for a new upload link and send the file to it." };

// The link is used up whatever its PUT found wrong, so the answer says so. A not-found stays bare.
function spending(error: unknown): Refusal {
  const refusal = toRefusal(error);
  if (refusal.code === "not_found") return refusal;
  const details = { ...refusal.details, ...SPENT };
  return new Refusal(refusal.code, refusal.message, { cause: refusal, details });
}

async function receive(endpoint: Endpoint, storage: StorageDriver, c: Context<AppEnv>, token: string) {
  const link = await take(endpoint, token);
  try {
    return await accept(endpoint, storage, c, link);
  } catch (error) {
    throw spending(error);
  }
}

async function accept(endpoint: Endpoint, storage: StorageDriver, c: Context<AppEnv>, link: Taken) {
  const asset = await stillMayUpload(endpoint, link);
  const declared = Number(link.declared_size);
  const length = declaredLength(c);
  if (length > declared || declared > MAX_UPLOAD_BYTES)
    throw new Refusal("payload_too_large", "the body is longer than the link was made for");
  if (length < declared) throw sizeMismatch();
  const body = c.req.raw.body;
  if (body === null) throw new Refusal("validation_failed", "the body is empty");
  const key = originalKey(link.workspace_id, link.media_id);
  const proved = await storeOriginal(
    storage,
    key,
    await checkedBody(body, claimedType(link.mime), endpoint.logger),
    declared,
  );
  const scoped: Scope = (write, run) =>
    withKeyScope(
      endpoint.pool,
      { kind: link.caller_kind, keyId: link.caller_id, scopes: ["drafts:create"] },
      { target: link.workspace_id, permission: "library.edit", write },
      run,
    ).then((outcome) => {
      if (!outcome.ok) throw gone();
      return outcome.value;
    });
  return markUploaded(storage, link.workspace_id, asset, scoped, proved);
}

type Offered = {
  state: "ready" | "used" | "expired";
  file_name: string;
  mime: string | null;
  declared_size: string | null;
  expires_at: Date;
};

/**
 * What the upload page shows, for the signed-in person behind the link's key or app. It is a POST so the token is not
 * in an address a log keeps.
 */
export function registerUploadLinkRead(app: App, digest: Endpoint["digest"]): void {
  defineRoute(app, {
    method: "post",
    path: "/api/me/upload-link",
    policy: "session",
    access: "user",
    cookieOnly: true,
    body: z.strictObject({ token: z.string().max(128) }),
    handler: ({ c, body, inUserTx }) =>
      inUserTx(async (tx) => {
        if (!TOKEN.test(body.token)) throw gone();
        const [link] = await callDefinerRows<Offered>(tx, "SELECT * FROM app.media_upload_link_read($1)", [
          linkDigest({ digest }, body.token),
        ]);
        if (!link) throw gone();
        c.header("Cache-Control", "no-store");
        return {
          state: link.state,
          file_name: link.file_name,
          content_type: link.mime,
          size_bytes: link.declared_size === null ? null : Number(link.declared_size),
          expires_at: link.expires_at.toISOString(),
        };
      }),
  });
}

/**
 * The route a one-time upload link opens. It reads no cookie and takes no credential: the link is the credential, and
 * it is spent by the PUT that opens it, whatever the PUT then finds wrong with the bytes. A person who opens the link
 * is sent to the upload page, without the token being looked up.
 */
export function registerUploadLink(app: App, storage: StorageDriver): void {
  defineEndpoint(
    app,
    `${UPLOAD_PATH}/:token`,
    (endpoint) => async (c) => {
      const token = c.req.param("token") ?? "";
      const opened = c.req.method === "GET" || c.req.method === "HEAD";
      if (opened && TOKEN.test(token)) return c.redirect(`/uploads/${token}`, 303);
      if (c.req.method !== "PUT") throw gone();
      const done = await receive(endpoint, storage, c, token);
      return c.json({ data: { id: done.id } }, 200);
    },
    { template: `${UPLOAD_PATH}/{token}`, edge: true },
  );
}
