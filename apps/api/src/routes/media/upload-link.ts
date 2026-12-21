import { claimedType, MAX_UPLOAD_BYTES } from "@shoutory/core/media";
import type { StorageDriver } from "@shoutory/core/storage";
import { withKeyScope } from "@shoutory/db/context/scope";
import type { Context } from "hono";
import { Refusal } from "../../errors/refusal.js";
import { SAMPLE_BYTES, sniffedType } from "../../storage/sniff.js";
import { type App, type AppEnv, defineEndpoint, type Endpoint } from "../define-route.js";
import { assetOf, markUploaded, originalKey, type Scope, storeOriginal } from "./shared.js";

const UPLOAD_PATH = "/api/v1/uploads";
const TOKEN = /^[A-Za-z0-9_-]{32,128}$/;

/** The digest an upload link is kept as; its own prefix keeps it apart from the digest of a key. */
export const linkDigest = (endpoint: Pick<Endpoint, "digest">, token: string): Buffer =>
  endpoint.digest(`upload-link:${token}`);

interface Taken {
  workspace_id: string;
  media_id: string;
  caller_kind: "api_key" | "oauth_client";
  caller_id: string;
  mime: string | null;
  declared_size: string;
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

// The caller's live access is read again now: a link made by a member who has since lost the workspace opens nothing.
async function stillMayUpload(endpoint: Endpoint, link: Taken) {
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

async function receive(endpoint: Endpoint, storage: StorageDriver, c: Context<AppEnv>, token: string) {
  const link = await take(endpoint, token);
  const asset = await stillMayUpload(endpoint, link);
  const declared = Number(link.declared_size);
  const length = declaredLength(c);
  if (length > declared || declared > MAX_UPLOAD_BYTES)
    throw new Refusal("payload_too_large", "the body is longer than the link was made for");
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

/**
 * The route a one-time upload link opens. It reads no cookie and takes no credential: the link is the credential, and
 * it is spent by the PUT that opens it, whatever the PUT then finds wrong with the bytes.
 */
export function registerUploadLink(app: App, storage: StorageDriver): void {
  defineEndpoint(
    app,
    `${UPLOAD_PATH}/:token`,
    (endpoint) => async (c) => {
      if (c.req.method !== "PUT") throw gone();
      const done = await receive(endpoint, storage, c, c.req.param("token") ?? "");
      return c.json({ data: { id: done.id } }, 200);
    },
    `${UPLOAD_PATH}/{token}`,
  );
}
