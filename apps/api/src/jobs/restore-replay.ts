import type { StorageDriver } from "@shoutory/core/storage";
import { withSystem } from "@shoutory/db/context/system";
import type { AppPool } from "@shoutory/db/pool";
import { z } from "zod";
import type { Logger } from "../logging/logger.js";
import { eraseUserObjects } from "./erasure.js";
import { runPurges } from "./purge.js";

const LEDGER_FOLDER = "erasure-ledger/";
const PAGE = 1_000;
// A scan reads at most this many pages of 1,000 keys; the mark it leaves lets the next scan go on from there.
const LEDGER_PAGES = 100;
const PURGE_RUNS = 5;

export interface ReplayDeps {
  readonly pool: AppPool;
  readonly storage: StorageDriver;
  /** The keyed digest of an id, made with the instance pepper exactly as the API made it. */
  readonly subjectHmac: (id: string) => Buffer;
  readonly now: Date;
  readonly logger?: Logger;
  /** Ends a workspace's provider tokens before a purge deletes its salt, as the worker's purge does. */
  readonly revoke?: (workspaceId: string) => Promise<boolean>;
}

const objectSchema = z.object({
  kind: z.enum(["person", "workspace", "organization"]),
  subject_key_hmac: z.string().regex(/^[0-9a-f]{64}$/),
});
type Kind = z.infer<typeof objectSchema>["kind"];

interface Entry {
  readonly ledgerId: string;
  readonly kind: Kind;
  readonly hmac: string;
}

const idOf = (key: string): string | undefined => /^erasure-ledger\/([0-9a-f-]{36})\.json$/.exec(key)?.[1];

// The ledger ids in storage that the database does not hold: the entries a restore of an older backup has missed.
async function unknownIds(deps: ReplayDeps, ids: string[]): Promise<string[]> {
  if (ids.length === 0) return [];
  const known = await withSystem(deps.pool, "erasure", (tx) =>
    tx.query<{ id: string }>("SELECT id FROM app.erasure_ledger_known($1::uuid[])", [ids]),
  );
  const have = new Set(known.rows.map((row) => row.id));
  return ids.filter((id) => !have.has(id));
}

// The entries of the listed keys that the database lacks, read from their objects, at most `room` of them.
async function unknownEntries(deps: ReplayDeps, keys: string[], room: number): Promise<Entry[]> {
  const ids = keys.map(idOf).filter((id): id is string => id !== undefined);
  const found: Entry[] = [];
  for (const ledgerId of await unknownIds(deps, ids.slice(0, PAGE))) {
    const stream = await deps.storage.get(`${LEDGER_FOLDER}${ledgerId}.json`);
    if (stream === null) continue;
    const parsed = objectSchema.parse(JSON.parse(await new Response(stream).text()));
    found.push({ ledgerId, kind: parsed.kind, hmac: parsed.subject_key_hmac });
    if (found.length >= room) break;
  }
  return found;
}

/**
 * The ledger objects the database lacks, up to `limit` (one is enough to know a replay is due), reading only the keys
 * after `after`. `lastKey` is the last key read when every one of them is known: the next scan may start after it.
 */
export async function scanLedger(
  deps: ReplayDeps,
  options: { limit?: number; after?: string } = {},
): Promise<{ entries: Entry[]; lastKey: string | undefined }> {
  const limit = options.limit ?? Number.POSITIVE_INFINITY;
  const found: Entry[] = [];
  let lastKey = options.after;
  let cursor: string | undefined;
  for (let pages = 0; pages < LEDGER_PAGES; pages++) {
    // Only the first page starts after the mark; the following ones follow the cursor.
    const request =
      cursor !== undefined ? { cursor } : options.after !== undefined ? { after: options.after } : {};
    const listed = await deps.storage.list(LEDGER_FOLDER, request);
    found.push(...(await unknownEntries(deps, listed.keys, limit - found.length)));
    if (found.length >= limit) return { entries: found, lastKey: options.after };
    lastKey = listed.keys.at(-1) ?? lastKey;
    if (listed.next === null) break;
    cursor = listed.next;
  }
  return { entries: found, lastKey: found.length === 0 ? lastKey : options.after };
}

export async function pendingEntries(deps: ReplayDeps, limit = Number.POSITIVE_INFINITY): Promise<Entry[]> {
  return (await scanLedger(deps, { limit })).entries;
}

interface Candidate {
  readonly sort_key: string;
  readonly kind: "user" | "portal_contact" | "workspace" | "organization";
  readonly subject_id: string;
  readonly workspace_id: string | null;
}

async function* candidates(deps: ReplayDeps): AsyncGenerator<Candidate> {
  let after: string | null = null;
  for (;;) {
    const page = await withSystem(deps.pool, "erasure", (tx) =>
      tx.query<Candidate>(
        "SELECT sort_key, kind, subject_id, workspace_id FROM app.replay_candidates($1, $2)",
        [after, PAGE],
      ),
    );
    const last = page.rows[page.rows.length - 1];
    if (!last) return;
    yield* page.rows;
    after = last.sort_key;
  }
}

const classOf = (kind: Candidate["kind"]): Kind =>
  kind === "user" || kind === "portal_contact" ? "person" : kind;

export interface ReplayResult {
  readonly replayed: number;
  readonly failed: { readonly ledgerId: string; readonly reason: string }[];
  /** The workspaces that have no Owner now, which a replay of a person's erasure can cause. */
  readonly ownerless: string[];
}

async function erasePerson(deps: ReplayDeps, one: Candidate, entry: Entry): Promise<void> {
  if (one.kind === "user" && !(await eraseUserObjects(deps, one.subject_id))) throw new Error("objects_left");
  await withSystem(deps.pool, "erasure_replay", (tx) =>
    tx.query("SELECT app.replay_erase_person($1, $2, $3, $4, $5, $6)", [
      one.kind,
      one.subject_id,
      one.workspace_id,
      deps.subjectHmac(one.subject_id),
      entry.ledgerId,
      deps.now,
    ]),
  );
}

async function record(deps: ReplayDeps, entry: Entry): Promise<void> {
  await withSystem(deps.pool, "erasure", (tx) =>
    tx.query("SELECT app.replay_ledger_record($1, $2, $3)", [
      entry.ledgerId,
      entry.kind,
      Buffer.from(entry.hmac, "hex"),
    ]),
  );
}

async function markDeletion(deps: ReplayDeps, one: Candidate, entry: Entry): Promise<void> {
  await withSystem(deps.pool, "erasure", (tx) =>
    tx.query("SELECT app.replay_mark_deletion($1, $2, $3, $4)", [
      one.kind,
      one.subject_id,
      Buffer.from(entry.hmac, "hex"),
      deps.now,
    ]),
  );
}

// Workspaces and organizations are put past their grace and then purged like any other, objects first.
// A purge that throws stops the runs and is returned, so the entry that names it is not recorded as replayed.
async function finishPurges(
  deps: ReplayDeps,
): Promise<{ kind: "workspace" | "organization"; subject: string }[]> {
  const failures: { kind: "workspace" | "organization"; subject: string }[] = [];
  for (let run = 0; run < PURGE_RUNS; run++) {
    const counts = await runPurges({
      pool: deps.pool,
      storage: deps.storage,
      now: deps.now,
      onFailure: (one) => failures.push(one),
      ...(deps.logger ? { logger: deps.logger } : {}),
      ...(deps.revoke ? { revoke: deps.revoke } : {}),
    });
    if (counts.failed > 0 || counts.waiting + counts.objects_left + counts.revoke_pending === 0) break;
  }
  return failures;
}

// Each failed purge is named with the entry that asked for it; one no entry names is still reported, under no entry.
async function purgeFailures(deps: ReplayDeps, byHmac: Map<string, Entry>) {
  return (await finishPurges(deps)).map((one) => ({
    ledgerId: byHmac.get(deps.subjectHmac(one.subject).toString("hex"))?.ledgerId ?? "-",
    reason: `the purge of ${one.kind} ${one.subject} failed; see the log`,
  }));
}

/** Erases again every subject the ledger names that the restored database still holds, then records the entries. */
export async function replayLedger(deps: ReplayDeps): Promise<ReplayResult> {
  const entries = await pendingEntries(deps);
  if (entries.length === 0) return { replayed: 0, failed: [], ownerless: [] };
  const byHmac = new Map(entries.map((entry) => [entry.hmac, entry]));
  const failed: { ledgerId: string; reason: string }[] = [];
  for await (const one of candidates(deps)) {
    const entry = byHmac.get(deps.subjectHmac(one.subject_id).toString("hex"));
    if (entry === undefined || entry.kind !== classOf(one.kind)) continue;
    try {
      if (entry.kind === "person") await erasePerson(deps, one, entry);
      else await markDeletion(deps, one, entry);
    } catch (error) {
      failed.push({ ledgerId: entry.ledgerId, reason: error instanceof Error ? error.message : "failed" });
    }
  }
  failed.push(...(await purgeFailures(deps, byHmac)));
  const refused = new Set(failed.map((one) => one.ledgerId));
  for (const entry of entries) if (!refused.has(entry.ledgerId)) await record(deps, entry);
  return { replayed: entries.length - failed.length, failed, ownerless: await ownerlessWorkspaces(deps) };
}

// A replayed erasure may leave a workspace without an Owner: the report names each one for the operator to assign.
async function ownerlessWorkspaces(deps: ReplayDeps): Promise<string[]> {
  const found = await withSystem(deps.pool, "erasure", (tx) =>
    tx.query<{ workspace_id: string }>("SELECT workspace_id FROM app.replay_ownerless_workspaces()"),
  );
  return found.rows.map((row) => row.workspace_id);
}
