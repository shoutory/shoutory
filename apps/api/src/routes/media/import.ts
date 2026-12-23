import { createHash } from "node:crypto";
import { isImageType, isVideoType, MAX_UPLOAD_BYTES } from "@shoutory/core/media";
import type { StorageDriver } from "@shoutory/core/storage";
import type { EgressRequest, EgressResponse } from "@shoutory/provider-sdk/egress";
import { EgressError } from "@shoutory/provider-sdk/egress/errors";
import { fileTypeFromBuffer } from "file-type";
import { z } from "zod";
import { Refusal } from "../../errors/refusal.js";
import type { Logger } from "../../logging/logger.js";
import { type App, defineRoute } from "../define-route.js";
import { inFlightLimit } from "../in-flight.js";
import {
  BASE,
  callDefiner,
  EDIT_SPLIT,
  isHeic,
  markUploaded,
  originalKey,
  type Scope,
  type Settled,
  workspaceParams,
} from "./shared.js";

// The URL is the member's, so it is reached only through the egress client under the operator policy. The bytes are
// fetched before anything is written, so a refused, too large or non-media URL leaves no row and no object. The type
// is the one the bytes have, never the one the host claims, and an encoded body is refused because the bytes would not
// be the ones that were checked.

export type ImportFetch = (request: EgressRequest) => Promise<EgressResponse>;

const importBody = z.strictObject({
  url: z.string().min(1).max(2048),
  file_name: z
    .string()
    .min(1)
    .max(255)
    .regex(/^[^\p{Cc}]+$/u)
    .optional(),
});

/** The whole fetch, body included: a 64 MiB file cannot be moved by the default 15 s on a slow link. */
const IMPORT_TIMEOUT_MS = 60_000;
// `fileTypeFromBuffer` needs no more than this to name any type it knows.
const SAMPLE_BYTES = 4100;
const MAX_NAME_LENGTH = 255;
const MAX_SOURCE_REF = 256;

type Reason = "address_not_allowed" | "too_large" | "unsupported_type" | "heic_unsupported" | "fetch_failed";
const refused = (reason: Reason) =>
  new Refusal("unprocessable_content", `import refused: ${reason}`, { details: { reason } });

/** One fixed reason for each egress failure, so the answer is no port scanner and never names the class, host or URL. */
export function reasonOf(error: EgressError): Reason {
  switch (error.class) {
    case "invalid_url":
    case "blocked_url":
    case "blocked_address":
    case "host_not_allowed":
    case "too_many_redirects":
    case "redirect_refused":
      return "address_not_allowed";
    case "size_exceeded":
      return "too_large";
    default:
      return "fetch_failed";
  }
}

export function fileNameOf(url: string, given?: string): string {
  if (given !== undefined) return given;
  if (!URL.canParse(url)) return "import";
  const last = new URL(url).pathname.split("/").pop() ?? "";
  let decoded: string;
  try {
    decoded = decodeURIComponent(last);
  } catch (error) {
    if (error instanceof URIError) return "import";
    throw error;
  }
  return decoded.replace(/\p{Cc}/gu, "").slice(0, MAX_NAME_LENGTH) || "import";
}

/** The origin of the URL (scheme, host, port) and nothing after it: a path or a query can hold a token. */
const originOf = (url: string): string | null => {
  const origin = new URL(url).origin;
  return origin.length <= MAX_SOURCE_REF ? origin : null;
};

/**
 * The bytes of the URL. The request's own signal goes with the time limit, so a client that disconnects ends the fetch
 * (and the slot is handed back) instead of keeping both for the rest of the minute.
 */
export async function download(
  getFile: ImportFetch,
  url: string,
  logger: Logger | undefined,
  signal: AbortSignal,
): Promise<Uint8Array> {
  let response: EgressResponse;
  try {
    response = await getFile({
      url,
      headers: { "accept-encoding": "identity", accept: "image/*,video/*" },
      timeoutMs: IMPORT_TIMEOUT_MS,
      maxBytes: MAX_UPLOAD_BYTES,
      signal,
    });
  } catch (error) {
    if (!(error instanceof EgressError)) throw error;
    logger?.warn({ class: error.class }, "an import was refused");
    throw refused(reasonOf(error));
  }
  if (response.status !== 200) throw refused("fetch_failed");
  const encoding = response.headers["content-encoding"];
  if (encoding !== undefined && String(encoding).trim().toLowerCase() !== "identity")
    throw refused("unsupported_type");
  return response.body;
}

export async function typeOf(bytes: Uint8Array): Promise<string> {
  const found = await fileTypeFromBuffer(bytes.subarray(0, SAMPLE_BYTES));
  if (found && isHeic(found.mime, "")) throw refused("heic_unsupported");
  if (!found || !(isImageType(found.mime) || isVideoType(found.mime))) throw refused("unsupported_type");
  return found.mime;
}

export const streamOf = (bytes: Uint8Array) =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });

async function register(
  scoped: Scope,
  fields: { name: string; mime: string; origin: string | null; size: number; cap: number | null },
): Promise<string> {
  return (
    await scoped(true, (tx, scope) =>
      callDefiner<{ id: string }>(
        tx,
        "SELECT app.media_register($1, $2, $3, 'url_import', $4, NULL, NULL, $5, $6) AS id",
        [scope.workspaceId, fields.name, fields.mime, fields.origin, fields.size, fields.cap],
      ),
    )
  ).id;
}

// An import holds its file (up to 64 MiB, about twice that while it is read) for its whole run. A key or an app holds at
// most one of the two places, so a program cannot keep a person from importing.
const BUSY = "too many imports are running";
const takeSlot = inFlightLimit(2, BUSY);
const takeProgramSlot = inFlightLimit(1, BUSY);

async function inSlot<T>(program: boolean, run: () => Promise<T>): Promise<T> {
  const own = program ? takeProgramSlot() : undefined;
  try {
    const release = takeSlot();
    try {
      return await run();
    } finally {
      release();
    }
  } finally {
    own?.();
  }
}

const importOutput = z.object({ id: z.string(), duplicate: z.boolean() });

export function registerImport(
  app: App,
  storage: StorageDriver,
  { getFile, logger, cap }: { getFile: ImportFetch; logger: Logger; cap: number | null },
): void {
  defineRoute(app, {
    method: "post",
    path: `${BASE}/import`,
    policy: "either",
    scope: "drafts:create",
    publicApi: true,
    idempotent: "store",
    output: importOutput,
    access: EDIT_SPLIT,
    params: workspaceParams,
    body: importBody,
    status: 201,
    handler: async ({ c, scoped, body }) => {
      // The first scoped call is the authorization: nothing is fetched for a caller who may not import or for an
      // archived workspace.
      const workspaceId = await scoped(true, async (_tx, scope) => scope.workspaceId, {
        writesNothing: true,
      });
      return inSlot(c.get("apiKey") !== undefined, () => {
        const on = { storage, getFile, logger, cap, scoped, workspaceId, signal: c.req.raw.signal };
        return importOne(on, body);
      });
    },
  });
}

interface Import {
  storage: StorageDriver;
  getFile: ImportFetch;
  logger: Logger;
  cap: number | null;
  scoped: Scope;
  workspaceId: string;
  signal: AbortSignal;
}

async function importOne(
  { storage, getFile, logger, cap, scoped, workspaceId, signal }: Import,
  body: z.infer<typeof importBody>,
): Promise<Settled> {
  const bytes = await download(getFile, body.url, logger, signal);
  const mime = await typeOf(bytes);
  const name = fileNameOf(body.url, body.file_name);
  const id = await register(scoped, { name, mime, origin: originOf(body.url), size: bytes.length, cap });
  await storage.put(originalKey(workspaceId, id), streamOf(bytes), bytes.length, { ifAbsent: true });
  const asset = { id, state: "pending_upload", created_at: new Date(), mime, byte_size: null, sha256: null };
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const proved = { sha256, size: bytes.length };
  const live = await markUploaded(storage, workspaceId, asset, scoped, proved, { answer: true });
  logger.info({ mediaId: live.id }, "a file was imported");
  return live;
}
