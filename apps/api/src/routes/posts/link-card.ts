import { createHash } from "node:crypto";
import { readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CARD_IMAGE_RULES } from "@shoutory/core/media";
import type { StorageDriver } from "@shoutory/core/storage";
import type { TenantTx } from "@shoutory/db/context";
import { z } from "zod";
import { Refusal } from "../../errors/refusal.js";
import { type LinkCard, readLinkCard } from "../../feeds/card.js";
import { type App, defineRoute, type Scoped } from "../../http/define-route.js";
import { scratchFor } from "../../jobs/media/scratch.js";
import { ImageChildError, runFitChild } from "../../jobs/media/sharp-run.js";
import type { ImportFetch } from "../../media/fetch.js";
import { callDefiner, markUploaded, originalKey } from "../../media/shared.js";
import { inFlightLimit } from "../in-flight.js";

// The card a link gets, read once when the writer asks and kept in the post; publishing asks the page for nothing.
// The page's picture becomes a file of the workspace, small enough for a card.

const CARD_IMAGE_BYTES = CARD_IMAGE_RULES.limits.imageMaxBytes.value;
const CARD_IMAGE_EDGE = 2000;
const CARD_MIMES = ["image/jpeg", "image/png", "image/webp", "image/gif"];
// A writer waits for the answer, so a picture that takes long to make smaller is left out.
const CARD_FIT_TIME_MS = 10_000;
// A page and a picture of 10 MiB are held at once.
const takeSlot = inFlightLimit(2, "too many link cards are being read");
const reading = new Set<string>();

// One read at a time per workspace, so no workspace holds both of the process.
function takeSlots(workspaceId: string): () => void {
  if (reading.has(workspaceId))
    throw new Refusal("too_many_requests", "a link card is being read", { retryAfterSeconds: 5 });
  const release = takeSlot();
  reading.add(workspaceId);
  return () => {
    reading.delete(workspaceId);
    release();
  };
}

interface Deps {
  readonly storage: StorageDriver;
  readonly getFile: ImportFetch;
  readonly cap: number | null;
}

interface Request {
  readonly scoped: Scoped;
  readonly workspaceId: string;
  readonly signal: AbortSignal;
}

async function spendToken(tx: TenantTx, workspaceId: string): Promise<void> {
  const key = createHash("sha256").update(`link_card\0${workspaceId}`).digest("hex");
  const taken = await tx.query<{ allowed: boolean; retry_after_seconds: number }>(
    "SELECT * FROM app.bucket_take($1, 'link_card', 1)",
    [key],
  );
  if (taken.rows[0]?.allowed !== true)
    throw new Refusal("too_many_requests", "too many link cards", {
      retryAfterSeconds: Math.max(1, taken.rows[0]?.retry_after_seconds ?? 1),
    });
}

async function smaller(bytes: Uint8Array, signal: AbortSignal): Promise<Uint8Array | undefined> {
  if (bytes.length <= CARD_IMAGE_BYTES) return bytes;
  const dir = await scratchFor(tmpdir(), bytes.length);
  try {
    const inputPath = join(dir, "input");
    await writeFile(inputPath, bytes);
    const fitted = await runFitChild({
      inputPath,
      outputDir: dir,
      maxBytes: CARD_IMAGE_BYTES,
      maxEdge: CARD_IMAGE_EDGE,
      timeoutMs: CARD_FIT_TIME_MS,
      signal,
    });
    return fitted.ok ? await readFile(fitted.path) : undefined;
  } catch (error) {
    if (error instanceof ImageChildError) return undefined;
    throw error;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const NO_ROOM: ReadonlySet<unknown> = new Set(["storage_full", "pending_uploads_full"]);

// The file the picture goes into; none where the workspace has no room for it.
async function registered(deps: Deps, { scoped, workspaceId }: Request, mime: string, size: number) {
  try {
    const made = await scoped(true, (tx) =>
      callDefiner<{ id: string }>(
        tx,
        "SELECT app.media_register($1, 'link-card', $2, 'url_import', NULL, NULL, NULL, $3, $4) AS id",
        [workspaceId, mime, size, deps.cap],
      ),
    );
    return made.id;
  } catch (error) {
    if (error instanceof Refusal && NO_ROOM.has(error.details?.reason)) return undefined;
    throw error;
  }
}

// The picture as a file of the workspace; one that cannot be read or made small enough costs only the picture.
async function storedImage(deps: Deps, { scoped, workspaceId, signal }: Request, image: LinkCard["image"]) {
  if (image === undefined || !CARD_MIMES.includes(image.mime)) return undefined;
  const bytes = await smaller(image.bytes, signal);
  if (bytes === undefined) return undefined;
  const id = await registered(deps, { scoped, workspaceId, signal }, image.mime, bytes.length);
  if (id === undefined) return undefined;
  const body = new Blob([new Uint8Array(bytes)]).stream();
  await deps.storage.put(originalKey(workspaceId, id), body, bytes.length, { ifAbsent: true });
  const asset = { id, state: "pending_upload", created_at: new Date(), mime: image.mime, byte_size: null };
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const proved = { sha256, size: bytes.length };
  const live = await markUploaded(deps.storage, workspaceId, { ...asset, sha256: null }, scoped, proved);
  return { media_id: live.id, sha256 };
}

const cardOutput = z.object({
  card: z
    .object({
      uri: z.string(),
      title: z.string(),
      description: z.string(),
      image: z.object({ media_id: z.string(), sha256: z.string() }).optional(),
    })
    .nullable(),
});

async function cardOf(
  deps: Deps,
  request: Request,
  url: string,
): Promise<z.infer<typeof cardOutput>["card"]> {
  const read = await readLinkCard(url, deps.getFile);
  if (read === null) return null;
  const image = await storedImage(deps, request, read.image);
  const words = { uri: read.uri, title: read.title, description: read.description };
  return image === undefined ? words : { ...words, image };
}

export function registerLinkCard(app: App, deps: Deps): void {
  defineRoute(app, {
    method: "post",
    path: "/api/v1/workspaces/{workspace_id}/link-card",
    policy: "either",
    scope: "drafts:create",
    publicApi: true,
    idempotent: "store",
    output: cardOutput,
    // A card is part of writing a post, and its picture never enters the library.
    access: { workspace: "workspace_id", permission: "posts.edit", split: true },
    params: z.strictObject({ workspace_id: z.uuid().transform((id) => id.toLowerCase()) }),
    body: z.strictObject({ url: z.string().min(1).max(2000) }),
    handler: async ({ c, scoped, body }) => {
      let release: () => void = () => undefined;
      try {
        // The first call is the authorization, the slots and the limit: nothing is fetched for a caller refused here,
        // and one turned away for a slot spends nothing.
        const workspaceId = await scoped(
          true,
          async (tx, scope) => {
            release = takeSlots(scope.workspaceId);
            await spendToken(tx, scope.workspaceId);
            return scope.workspaceId;
          },
          { writesNothing: true },
        );
        const card = await cardOf(deps, { scoped, workspaceId, signal: c.req.raw.signal }, body.url);
        return await scoped(true, async () => ({ card }), { answer: true });
      } finally {
        release();
      }
    },
  });
}
