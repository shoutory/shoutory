import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { open, stat } from "node:fs/promises";
import { basename, extname } from "node:path";
import { z } from "zod";
import type { Command, Context, Input } from "../command.js";
import { CliError, EXIT, exitForStatus } from "../errors.js";
import { type Api, ApiError, type ApiRequest, answerOf, IN_MEDIA, send, sendWrite } from "../http.js";
import { REJECT_WORDS, wordsOf } from "../words.js";
import { read, signedInApi, workspaceOf } from "./signed-in.js";

// A part of 16 MiB on a slow line takes minutes.
const UPLOAD_TIMEOUT_MS = 10 * 60_000;

export interface UploadTarget {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
}

/** The address signs the upload, so no failure repeats it. */
async function put(api: Api, url: URL, headers: Headers, body: Uint8Array<ArrayBuffer>): Promise<void> {
  let answer: Response;
  try {
    const signal = AbortSignal.timeout(UPLOAD_TIMEOUT_MS);
    answer = await api.transport(url, { method: "PUT", headers, body, redirect: "error", signal });
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    throw new CliError(EXIT.other, `the upload could not be sent (${error.name})`);
  }
  await answer.body?.cancel();
  if (answer.ok) return;
  throw new CliError(exitForStatus(answer.status), `the upload was refused with status ${answer.status}`);
}

/** Sends the bytes of one file or part to the address the server answered with. */
export async function putUpload(
  api: Api,
  target: UploadTarget,
  bytes: Uint8Array<ArrayBuffer>,
): Promise<void> {
  const url = new URL(target.url, api.server);
  const own = url.origin === api.server.origin;
  const plain = url.protocol === "http:" && api.server.protocol === "http:";
  if (!own && url.protocol !== "https:" && !plain) {
    throw new CliError(EXIT.other, "the server named an upload address that is not https");
  }
  // The storage server is another party: it gets the listed headers and nothing that signs a person in.
  const headers = new Headers(target.headers);
  headers.delete("authorization");
  headers.delete("cookie");
  if (own && api.token !== undefined) headers.set("authorization", `Bearer ${api.token}`);
  await put(api, url, headers, bytes);
}

const PARTS_PER_CALL = 20;

const partUrls = z.object({
  data: z.object({
    parts: z.array(
      z.object({ number: z.number(), url: z.string(), headers: z.record(z.string(), z.string()) }),
    ),
  }),
});

/** The digest of the whole file, read in pieces. */
async function hashOf(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

/** One stretch of the file; a large one is never held in memory whole. */
async function sliceOf(path: string, from: number, length: number): Promise<Uint8Array<ArrayBuffer>> {
  const handle = await open(path);
  try {
    const bytes = new Uint8Array(length);
    const { bytesRead } = await handle.read(bytes, 0, length, from);
    return bytes.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

interface Parted {
  readonly path: string;
  readonly size: number;
  readonly partSize: number;
  /** The media's own path on the server. */
  readonly media: string;
  /** Asked before every request: a long upload outlives an access token. */
  readonly signIn: () => Promise<Api & { readonly token: string }>;
}

async function sendGroup(parted: Parted, numbers: readonly number[]): Promise<void> {
  const { path, partSize, size, media } = parted;
  const bytesOf = (number: number) =>
    sliceOf(path, (number - 1) * partSize, Math.min(partSize, size - (number - 1) * partSize));
  const parts = [];
  for (const number of numbers) {
    const sha256 = createHash("sha256")
      .update(await bytesOf(number))
      .digest("hex");
    parts.push({ number, sha256 });
  }
  const api = await parted.signIn();
  const response = await send(api, {
    method: "POST",
    path: `${media}/parts`,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ parts }),
  });
  const { data } = await answerOf(response, partUrls, [api.token]);
  for (const target of data.parts) {
    const bytes = await bytesOf(target.number);
    await putUpload(await parted.signIn(), target, bytes);
  }
}

async function sendParts(parted: Parted): Promise<void> {
  const count = Math.ceil(parted.size / parted.partSize);
  for (let first = 1; first <= count; first += PARTS_PER_CALL) {
    const length = Math.min(PARTS_PER_CALL, count - first + 1);
    await sendGroup(
      parted,
      Array.from({ length }, (_, at) => first + at),
    );
  }
}

const SINGLE_LIMIT = 64 * 1024 * 1024;
const PARTS_LIMIT = 5 * 1024 * 1024 * 1024;
const POLL_MS = 2000;
const WAIT_MS = 10 * 60_000;

const TYPES: Readonly<Record<string, string>> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
};

const registered = z.object({
  data: z.object({
    id: z.uuid(),
    duplicate: z.boolean(),
    url: z.string().optional(),
    headers: z.record(z.string(), z.string()).optional(),
    part_size: z.number().int().positive().optional(),
  }),
});
const completed = z.object({ data: z.object({ id: z.uuid(), duplicate: z.boolean() }) });
const medium = z.object({ data: z.object({ state: z.string(), reject_reason: z.string().nullable() }) });

/** Why the server would not take a file of this size, told before anything is sent. */
function sizeProblem(mime: string, bytes: number): string | undefined {
  if (bytes === 0) return "the file is empty";
  if (mime.startsWith("image/")) return bytes > SINGLE_LIMIT ? "an image is at most 64 MiB" : undefined;
  return bytes > PARTS_LIMIT ? "a file is at most 5 GiB" : undefined;
}

async function described(path: string) {
  const mime = TYPES[extname(path).toLowerCase()];
  if (mime === undefined) {
    throw new CliError(EXIT.invalid, `the file must be one of ${Object.keys(TYPES).join(", ")}`);
  }
  const { size } = await stat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    throw new CliError(EXIT.invalid, `no file at ${path}; check the path`);
  });
  const problem = sizeProblem(mime, size);
  if (problem !== undefined) throw new CliError(EXIT.invalid, problem);
  return { byte_size: size, file_name: basename(path), mime, sha256: await hashOf(path) };
}

interface Upload {
  readonly path: string;
  readonly size: number;
  readonly workspace: string;
  readonly made: z.infer<typeof registered>["data"];
}

type Settled = z.infer<typeof completed>["data"];

/** Sends the bytes and answers what `complete` settled: the live copy, when another upload of the file won. */
async function transfer(context: Context, { path, size, workspace, made }: Upload): Promise<Settled> {
  const media = `/api/v1/workspaces/${workspace}/media/${made.id}`;
  const signIn = () => signedInApi(context);
  if (made.url !== undefined) {
    const target = { url: made.url, headers: made.headers ?? {} };
    await putUpload(await signIn(), target, await sliceOf(path, 0, size));
  } else if (made.part_size !== undefined) {
    await sendParts({ path, size, partSize: made.part_size, media, signIn });
  } else {
    throw new CliError(EXIT.other, "the server named no place to send the file");
  }
  const api = await signIn();
  const complete = { method: "POST", path: `${media}/complete` };
  const response = await sendWrite(api, complete, { sleep: context.sleep, look: IN_MEDIA });
  return (await answerOf(response, completed, [api.token])).data;
}

async function settle(context: Context, path: string, id: string): Promise<void> {
  const deadline = context.now() + WAIT_MS;
  let state = "";
  while (context.now() < deadline) {
    const { data } = await read(await signedInApi(context), path, medium);
    if (data.state === "ready") return;
    if (data.state === "rejected") {
      const why = data.reject_reason ? wordsOf(REJECT_WORDS, data.reject_reason) : "no reason given";
      throw new CliError(EXIT.invalid, `the file was rejected: ${why}`);
    }
    state = data.state;
    await context.sleep(POLL_MS);
  }
  throw new CliError(EXIT.other, `the file ${id} is still ${state}; look at it again later`);
}

/**
 * Registers the file. The register keeps no answer to replay, so when one was lost the retry finds its key used up;
 * it is then registered once more, under a new key.
 */
async function register(context: Context, api: Api & { token: string }, request: ApiRequest) {
  const how = { sleep: context.sleep, look: IN_MEDIA };
  const once = async () => answerOf(await sendWrite(api, request, how), registered, [api.token]);
  try {
    return (await once()).data;
  } catch (error) {
    if (!(error instanceof ApiError) || error.reason !== "idempotency_key_consumed") throw error;
    return (await once()).data;
  }
}

async function run(input: Input, context: Context) {
  const path = input.args[0] ?? "";
  const declared = await described(path);
  const api = await signedInApi(context);
  const workspace = await workspaceOf(input, api);
  const request = {
    method: "POST",
    path: `/api/v1/workspaces/${workspace}/media`,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(declared),
  };
  const made = await register(context, api, request);
  let kept: Settled = { id: made.id, duplicate: made.duplicate };
  if (!made.duplicate) {
    kept = await transfer(context, { path, size: declared.byte_size, workspace, made });
    await settle(context, `${request.path}/${kept.id}`, kept.id);
  }
  const note = kept.duplicate ? " (the workspace already had this file)" : "";
  return { json: kept, lines: [`Uploaded ${kept.id}${note}`] };
}

// The server answers only once it has fetched the file, which may take a minute.
const IMPORT_TIMEOUT_MS = 90_000;

const imported = z.object({ data: z.object({ id: z.string(), duplicate: z.boolean() }) });

/** The address is not repeated: it may carry a signature that lets anyone read the file. */
function sourceOf(value: string): string {
  if (URL.canParse(value) && new URL(value).protocol === "https:") return value;
  throw new CliError(EXIT.usage, "give an https address for the server to fetch");
}

async function runImport(input: Input, context: Context) {
  const url = sourceOf(input.args[0] ?? "");
  const api = await signedInApi(context);
  const workspace = await workspaceOf(input, api);
  const path = `/api/v1/workspaces/${workspace}/media`;
  const request = {
    method: "POST",
    path: `${path}/import`,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ url }),
    timeoutMs: IMPORT_TIMEOUT_MS,
  };
  const response = await sendWrite(api, request, { sleep: context.sleep, look: IN_MEDIA });
  const { data } = await answerOf(response, imported, [api.token, url]);
  if (!data.duplicate) await settle(context, `${path}/${data.id}`, data.id);
  const note = data.duplicate ? " (the workspace already had this file)" : "";
  return { json: data, lines: [`Imported ${data.id}${note}`] };
}

export const mediaImport: Command = {
  name: "media import",
  usage: "media import <https url> [--workspace <id>]",
  options: { workspace: { type: "string" } },
  args: ["https url"],
  routes: [
    "POST /api/v1/workspaces/{workspace_id}/media/import",
    "GET /api/v1/workspaces/{workspace_id}/media/{media_id}",
  ],
  run: runImport,
};

export const mediaUpload: Command = {
  name: "media upload",
  usage: "media upload <file> [--workspace <id>]",
  options: { workspace: { type: "string" } },
  args: ["file"],
  routes: [
    "POST /api/v1/workspaces/{workspace_id}/media",
    "PUT /api/v1/workspaces/{workspace_id}/media/{media_id}/original",
    "POST /api/v1/workspaces/{workspace_id}/media/{media_id}/parts",
    "PUT /api/v1/workspaces/{workspace_id}/media/{media_id}/parts/{number}",
    "POST /api/v1/workspaces/{workspace_id}/media/{media_id}/complete",
    "GET /api/v1/workspaces/{workspace_id}/media/{media_id}",
  ],
  run,
};
