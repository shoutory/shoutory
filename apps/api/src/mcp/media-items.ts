import { createHash, randomUUID } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";
import { z } from "zod";
import type { ResolvedKey } from "../auth/api-key.js";
import type { RouteAnswer } from "../routes/define-route.js";
import type { Call } from "./call.js";
import { asRecord, dataOf, ToolFailure } from "./result.js";

// Media given as an address or as a ChatGPT file is fetched by the one guarded import of this server. A signed address
// goes into that fetch and nowhere else: not into a name, a hash, a stored answer or a file name.

const MAX_ITEMS = 4;
/** Imports, processing and the write share this, inside the deadline of the whole tool. */
const BUDGET_MS = 20_000;
const POLL_MS = 250;
const MAX_TAGS = 32;
const UNNAMED_FILE = "chatgpt-file";
const AGAIN = "Send the same call again.";
const OWN = "This file is already in Shoutory: pass its media_id instead.";
const BAD_ADDRESS = "Use a public https address of an image or a video, or pass a media_id.";
const HINTS: Readonly<Record<string, string>> = {
  address_not_allowed: BAD_ADDRESS,
  fetch_failed: BAD_ADDRESS,
  storage_full:
    "The workspace's media storage is full: delete files you no longer need, then send the call again.",
  too_large: "Use a smaller file: an import takes up to 64 MiB.",
  unsupported_type: "Use an image or a video in another format, or pass a media_id.",
  heic_unsupported: "A HEIC photo cannot be read: send it as a JPEG or a PNG.",
};

const address = z.string().min(1).max(2048);
const tag = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[^\p{Cc}]+$/u);

export const mediaUrls = z
  .array(z.strictObject({ url: address, tags: z.array(tag).max(MAX_TAGS).optional() }))
  .max(MAX_ITEMS)
  .optional()
  .describe("Public https addresses of images or a video to import and attach.");

// ChatGPT fills this shape itself and may add fields of its own.
export const files = z
  .array(
    z.object({
      download_url: address,
      file_id: z.string().min(1).max(512),
      mime_type: z.string().max(255).optional(),
      file_name: z.string().min(1).max(255).optional(),
    }),
  )
  .max(MAX_ITEMS)
  .optional()
  .describe("Files the person gave in the chat.");

export const itemsOutput = z
  .array(
    z.object({
      media_id: z.string().optional(),
      state: z.enum(["ready", "processing", "rejected", "not_started"]),
      reason: z.string().optional(),
      fix_hint: z.string().optional(),
      /** The tags asked for that the file has no room for. */
      tags_left_out: z.array(z.string()).optional(),
    }),
  )
  .optional();

type Item = NonNullable<z.infer<typeof itemsOutput>>[number];

/** For an answer that otherwise leaves the items out: the ones whose tags did not all fit. */
export const withLeftOut = (items: readonly Item[]) => {
  const short = items.filter((item) => item.tags_left_out !== undefined);
  return short.length === 0 ? {} : { items: short };
};

interface Wanted {
  readonly url: string;
  readonly fileName: string | undefined;
  readonly tags: string[];
  /** What names the item across calls: the address, or the file's id, never its download address. */
  readonly identity: readonly [kind: "url" | "file", value: string];
}

/** The two lists share one limit, so it is checked on the whole input. */
export const itemLimit = [
  (value: { media_urls?: unknown[] | undefined; files?: unknown[] | undefined }): boolean =>
    (value.media_urls?.length ?? 0) + (value.files?.length ?? 0) <= MAX_ITEMS,
  `At most ${MAX_ITEMS} address and file items.`,
] as const;

export function wantedOf(input: {
  media_urls?: z.infer<typeof mediaUrls>;
  files?: z.infer<typeof files>;
}): Wanted[] {
  return [
    ...(input.media_urls ?? []).map((one) => ({
      url: one.url,
      fileName: undefined,
      tags: one.tags ?? [],
      identity: ["url", one.url] as const,
    })),
    ...(input.files ?? []).map((one) => ({
      url: one.download_url,
      // Without a name the import would take one from the address.
      fileName: one.file_name ?? UNNAMED_FILE,
      tags: [],
      identity: ["file", one.file_id] as const,
    })),
  ];
}

interface Run {
  readonly call: Call;
  readonly key: ResolvedKey;
  readonly workspace: string;
  readonly callKey: string;
  readonly until: AbortSignal;
}

const late: Item = { state: "processing", fix_hint: AGAIN };

// Answers `late` once the time is up. The work goes on, so the same call sent again finds what it made.
function within(run: Run, work: Promise<Item>): Promise<Item> {
  return new Promise((resolve, reject) => {
    const give = () => resolve(late);
    run.until.addEventListener("abort", give, { once: true });
    work.then(resolve, (error: unknown) => {
      if (!run.until.aborted) return reject(error);
      run.call.endpoint.logger.warn({ err: error }, "an import outlived its call and failed");
    });
  });
}

// Answers the tags the file has no room for.
async function addTags(run: Run, id: string, tags: readonly string[]): Promise<string[]> {
  if (tags.length === 0) return [];
  const { call, key, workspace } = run;
  return call.scoped(key, workspace, { write: true, permission: "library.edit" }, async (tx) => {
    await tx.query("SELECT app.media_set_metadata($1, $2, NULL, NULL, NULL, $3::text[])", [
      workspace,
      id,
      tags,
    ]);
    const held = await tx.query<{ tags: string[] }>(
      "SELECT tags FROM app.media_assets WHERE workspace_id = $1 AND id = $2",
      [workspace, id],
    );
    return tags.filter((tag) => !held.rows[0]?.tags.includes(tag));
  });
}

export const fixHintOf = (reason: string): string => HINTS[reason] ?? "Use another file, or pass a media_id.";

// What the import refused about this item; anything else it refused is the call's own failure.
function refusalOf(answer: RouteAnswer): Item | undefined {
  if (answer.status === 429) return { state: "not_started", fix_hint: AGAIN };
  const reason = asRecord(asRecord(asRecord(answer.body).error).details).reason;
  if ((answer.status === 409 || answer.status === 422) && typeof reason === "string") {
    return { state: "rejected", reason, fix_hint: fixHintOf(reason) };
  }
  return undefined;
}

async function fetchOne(run: Run, one: Wanted): Promise<Record<string, unknown>> {
  const answer = await run.call.rest(run.key, {
    method: "POST",
    path: `/api/v1/workspaces/${run.workspace}/media/import`,
    body: { url: one.url, ...(one.fileName === undefined ? {} : { file_name: one.fileName }) },
    // A key of its own each time: a new download address under an old key would be refused as other input.
    idempotencyKey: `mcp-import-${randomUUID()}`,
  });
  const refused = refusalOf(answer);
  if (refused) return { ...refused };
  const id = String(dataOf(answer).id);
  const left = await addTags(run, id, one.tags);
  return { media_id: id, state: "processing", ...(left.length === 0 ? {} : { tags_left_out: left }) };
}

const isOwn = (url: string, origins: readonly string[]): boolean =>
  URL.canParse(url) && origins.includes(new URL(url).origin);

async function importItem(run: Run, one: Wanted): Promise<Item> {
  if (isOwn(one.url, run.call.deps.ownOrigins)) {
    return { state: "rejected", reason: "address_not_allowed", fix_hint: OWN };
  }
  const [kind, value] = one.identity;
  const named = kind === "url" ? [kind, run.callKey, value] : [kind, value];
  const spec = {
    name: `fb:media:${createHash("sha256").update(JSON.stringify(named)).digest("hex")}`,
    input: JSON.stringify([value, one.tags]),
    callKey: run.callKey,
    fallback: false,
    // Kept once there is a media id, so no later call fetches the file again.
    keep: (made: Record<string, unknown>) => typeof made.media_id === "string",
  };
  try {
    return (await run.call.once(run.key, run.workspace, spec, () => fetchOne(run, one))) as Item;
  } catch (error) {
    // Another call holds the name: that import is still running.
    if (error instanceof ToolFailure && error.code === "conflict") return late;
    throw error;
  }
}

interface Stored {
  readonly id: string;
  readonly state: string;
  readonly reject_reason: string | null;
}

async function statesOf(run: Run, ids: readonly string[]): Promise<Map<string, Stored>> {
  const { call, key, workspace } = run;
  // A key that may only draft holds no right to view the library, so the right it imported under reads the state.
  return call.scoped(key, workspace, { write: false, permission: "library.edit" }, async (tx) => {
    const found = await tx.query<Stored>(
      "SELECT id, state, reject_reason FROM app.media_assets WHERE workspace_id = $1 AND id = ANY($2::uuid[])",
      [workspace, ids],
    );
    return new Map(found.rows.map((row) => [row.id, row]));
  });
}

function standingOf(item: Item, stored: Stored | undefined): Item {
  if (item.media_id === undefined) return item;
  const kept = {
    media_id: item.media_id,
    ...(item.tags_left_out === undefined ? {} : { tags_left_out: item.tags_left_out }),
  };
  if (stored?.state === "ready") return { ...kept, state: "ready" };
  if (!stored || stored.state === "rejected" || stored.state === "deleted") {
    const reason = stored?.reject_reason ?? "unavailable";
    return { ...kept, state: "rejected", reason, fix_hint: fixHintOf(reason) };
  }
  return { ...kept, state: "processing", fix_hint: AGAIN };
}

async function settle(run: Run, items: readonly Item[]): Promise<Item[]> {
  const ids = items.flatMap((item) => item.media_id ?? []);
  if (ids.length === 0) return [...items];
  for (;;) {
    const states = await statesOf(run, ids);
    const now = items.map((item) => standingOf(item, states.get(item.media_id ?? "")));
    const waiting = now.some((item) => item.media_id !== undefined && item.state === "processing");
    if (!waiting || run.until.aborted) return now;
    await pause(POLL_MS);
  }
}

/** Imports the items one after the other and waits, within the budget, until each is ready or cannot be. */
export async function importItems(
  call: Call,
  key: ResolvedKey,
  workspace: string,
  callKey: string,
  wanted: readonly Wanted[],
): Promise<Item[]> {
  if (wanted.length === 0) return [];
  if (!call.deps.imports) {
    throw new ToolFailure(
      "unavailable",
      "Importing media from an address is turned off on this server.",
      "Upload with create_upload_link and pass media_ids.",
    );
  }
  const run = { call, key, workspace, callKey, until: AbortSignal.timeout(BUDGET_MS) };
  const items: Item[] = [];
  for (const one of wanted) {
    items.push(
      run.until.aborted ? { state: "not_started", fix_hint: AGAIN } : await within(run, importItem(run, one)),
    );
  }
  return settle(run, items);
}
