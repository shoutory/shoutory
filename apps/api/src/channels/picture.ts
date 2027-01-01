import { randomUUID } from "node:crypto";
import { readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StorageDriver } from "@shoutory/core/storage";
import { type TenantTx, withTenant } from "@shoutory/db/context";
import type { AppPool } from "@shoutory/db/pool";
import { EgressError } from "@shoutory/provider-sdk/egress/errors";
import { fileTypeFromBuffer } from "file-type";
import { Refusal } from "../errors/refusal.js";
import { scratchFor } from "../jobs/media/scratch.js";
import { runSharpChild } from "../jobs/media/sharp-run.js";
import type { Logger } from "../logging/logger.js";
import { type ImportFetch, streamOf } from "../media/fetch.js";
import type { ChannelProvider, CredentialService } from "./credentials.js";

// Our own small copy of the picture of a channel's account. A page of ours loads no remote picture, and one network's
// address of it holds a secret: the address is never answered, and that one is never held at all.

// An account's picture is a small file: one beyond this is not taken.
const MAX_BYTES = 5 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 10_000;
const ACCEPTED: ReadonlySet<string> = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);

export interface PictureDeps {
  readonly pool: AppPool;
  readonly storage: StorageDriver;
  /** The guarded egress of an address a member names; absent, no picture given as an address is fetched. */
  readonly getFile: ImportFetch | undefined;
  readonly credentials: CredentialService;
  readonly logger: Logger;
  readonly scratchDir?: string | undefined;
}

export interface PictureOf {
  readonly workspaceId: string;
  readonly channelId: string;
  readonly provider: ChannelProvider;
  /** The open address the network just named; null where the account has none; absent where it was not read. */
  readonly address?: string | null | undefined;
}

export type KeepPicture = (of: PictureOf) => Promise<void>;

// The bytes of the account's picture, null where the account has none, nothing where they could not be read.
type Found = Uint8Array | null | undefined;

interface Held {
  readonly address: string | null;
  readonly picture_key: string | null;
}

function asJob<T>(pool: AppPool, workspaceId: string, run: (tx: TenantTx) => Promise<T>): Promise<T> {
  return withTenant(
    pool,
    { principalKind: "job", principalId: randomUUID(), workspaceIds: [workspaceId] },
    run,
  );
}

// The account's own server names the address, so it leaves as any address a person names: no redirect is followed.
async function fromAddress(deps: PictureDeps, url: string): Promise<Found> {
  if (deps.getFile === undefined) return undefined;
  try {
    const response = await deps.getFile({
      url,
      headers: { "accept-encoding": "identity", accept: "image/*" },
      timeoutMs: FETCH_TIMEOUT_MS,
      maxBytes: MAX_BYTES,
      followRedirects: false,
    });
    const encoding = String(response.headers["content-encoding"] ?? "identity");
    const plain = encoding.trim().toLowerCase() === "identity";
    return response.status === 200 && plain ? response.body : undefined;
  } catch (error) {
    if (!(error instanceof EgressError)) throw error;
    deps.logger.warn({ event: "channel_picture_refused", class: error.class }, "a picture was not fetched");
    return undefined;
  }
}

// The network's own code reads it, through the network's own egress: its address never leaves that call.
async function fromAdapter(deps: PictureDeps, of: PictureOf): Promise<Found> {
  const { workspaceId, channelId, provider } = of;
  const token = await deps.credentials.open(workspaceId, channelId);
  const egress = await deps.credentials.egressFor(workspaceId, channelId, provider, FETCH_TIMEOUT_MS);
  const facts = await deps.credentials.channelFactsOf(workspaceId, channelId);
  const result = await provider.adapter.picture?.(
    { fetch: egress.fetch, now: () => new Date(), resolveTxt: egress.resolveTxt },
    { accessToken: token.accessToken, ...facts },
  );
  if (!result?.ok) return undefined;
  if (result.picture === undefined) return null;
  return result.picture.bytes.length <= MAX_BYTES ? result.picture.bytes : undefined;
}

async function found(deps: PictureDeps, of: PictureOf, stored: string | null): Promise<Found> {
  if (of.provider.adapter.picture !== undefined) return fromAdapter(deps, of);
  if (of.address === null) return null;
  const address = of.address ?? stored;
  return address === null ? undefined : fromAddress(deps, address);
}

// Decoded and re-encoded small in the image child, bounded in pixels there; what is no picture keeps nothing.
async function smallCopy(deps: PictureDeps, bytes: Uint8Array): Promise<Uint8Array | undefined> {
  const sniffed = await fileTypeFromBuffer(bytes);
  if (sniffed === undefined || !ACCEPTED.has(sniffed.mime)) return undefined;
  const dir = await scratchFor(deps.scratchDir ?? tmpdir(), bytes.length);
  try {
    const inputPath = join(dir, "input");
    await writeFile(inputPath, bytes);
    const made = await runSharpChild({ inputPath, outputDir: dir });
    return made.ok && made.mime === sniffed.mime ? await readFile(made.files.thumb) : undefined;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function holds(storage: StorageDriver, key: string | null, copy: Uint8Array): Promise<boolean> {
  const stored = key === null ? null : await storage.get(key);
  if (stored === null) return false;
  return Buffer.from(await new Response(stored).arrayBuffer()).equals(copy);
}

// A new object for each change, so no writer ever deletes one a row still names.
async function replace(deps: PictureDeps, of: PictureOf, copy: Uint8Array | null): Promise<void> {
  const { workspaceId, channelId } = of;
  const key = copy === null ? null : `ws/${workspaceId}/channels/${channelId}/${randomUUID()}.webp`;
  if (key !== null && copy !== null) await deps.storage.put(key, streamOf(copy), copy.length);
  let dropped: string | null;
  try {
    const answer = await asJob(deps.pool, workspaceId, (tx) =>
      tx.query<{ dropped: string | null }>("SELECT app.channel_picture_set($1, $2, $3) AS dropped", [
        workspaceId,
        channelId,
        key,
      ]),
    );
    dropped = answer.rows[0]?.dropped ?? null;
  } catch (error) {
    if (key !== null) await deps.storage.delete(key);
    throw error;
  }
  if (dropped !== null) await deps.storage.delete(dropped);
}

async function keep(deps: PictureDeps, of: PictureOf): Promise<void> {
  const held = await asJob(deps.pool, of.workspaceId, (tx) =>
    tx.query<Held>("SELECT address, picture_key FROM app.channel_picture_read($1, $2)", [
      of.workspaceId,
      of.channelId,
    ]),
  );
  const row = held.rows[0];
  if (row === undefined) return;
  const picture = await found(deps, of, row.address);
  if (picture === undefined) return;
  if (picture === null) {
    if (row.picture_key !== null) await replace(deps, of, null);
    return;
  }
  const copy = await smallCopy(deps, picture);
  if (copy === undefined || (await holds(deps.storage, row.picture_key, copy))) return;
  await replace(deps, of, copy);
}

/** Keeps a copy of the account's picture. It never fails its caller: a connect and a check stand without one. */
export const pictureKeeper =
  (deps: PictureDeps): KeepPicture =>
  async (of) => {
    try {
      await keep(deps, of);
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      // The name alone: a message may quote an address.
      deps.logger.warn(
        {
          event: "channel_picture_unkept",
          workspaceId: of.workspaceId,
          channelId: of.channelId,
          error: error.name,
        },
        "the picture of a channel was not kept",
      );
    }
  };

/** The kept copy as an answer. Without one the answer is not found, and the page draws initials. */
export async function servePicture(
  storage: StorageDriver,
  key: string | null | undefined,
  request: Request,
): Promise<Response> {
  const missing = () => new Refusal("not_found", "the channel has no picture");
  if (!key) throw missing();
  // The name of the object changes with the picture.
  const etag = `"${key.slice(key.lastIndexOf("/") + 1, -".webp".length)}"`;
  const headers = {
    etag,
    "content-type": "image/webp",
    "x-content-type-options": "nosniff",
    "cache-control": "private, no-cache",
  };
  if (request.headers.get("if-none-match") === etag) return new Response(null, { status: 304, headers });
  const body = await storage.get(key);
  if (body === null) throw missing();
  return new Response(body, { headers });
}
