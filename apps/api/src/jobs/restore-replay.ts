import type { StorageDriver } from "@shoutory/core/storage";
import { LABELLED_BY_FIRST } from "@shoutory/db/context/pepper";
import { withSystem } from "@shoutory/db/context/system";
import type { AppPool } from "@shoutory/db/pool";
import { z } from "zod";
import type { Logger } from "../logging/logger.js";
import { eraseUserObjects, personalOrganizations } from "./erasure.js";
import { type Due, purgeSubjects } from "./purge.js";

export const LEDGER_FOLDER = "erasure-ledger/";
const PAGE = 1_000;
// A scan reads at most this many pages of 1,000 keys; the mark it leaves lets the next scan go on from there.
const LEDGER_PAGES = 100;

export interface ReplayDeps {
  readonly pool: AppPool;
  /** The media storage, where the objects of an erased subject are. */
  readonly storage: StorageDriver;
  /** Where the ledger objects are. */
  readonly ledger: StorageDriver;
  /** The keyed digest of an id, made with the instance pepper exactly as the API made it. */
  readonly subjectHmac: (id: string) => Buffer;
  /** The same digest under each pepper used before: an entry written under one still finds its subject. */
  readonly older?: readonly { readonly version: string; readonly subjectHmac: (id: string) => Buffer }[];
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

type ScanDeps = Pick<ReplayDeps, "pool" | "ledger">;

// The ledger ids in storage that the database does not hold: the entries a restore of an older backup has missed.
async function unknownIds(deps: ScanDeps, ids: string[]): Promise<string[]> {
  if (ids.length === 0) return [];
  const known = await withSystem(deps.pool, "erasure", (tx) =>
    tx.query<{ id: string }>("SELECT id FROM app.erasure_ledger_known($1::uuid[])", [ids]),
  );
  const have = new Set(known.rows.map((row) => row.id));
  return ids.filter((id) => !have.has(id));
}

// The object of one entry; null when it is gone, "unread" when it cannot be read or is no entry.
async function entryAt(deps: ScanDeps, ledgerId: string): Promise<Entry | "unread" | null> {
  try {
    const stream = await deps.ledger.get(`${LEDGER_FOLDER}${ledgerId}.json`);
    if (stream === null) return null;
    const parsed = objectSchema.parse(JSON.parse(await new Response(stream).text()));
    return { ledgerId, kind: parsed.kind, hmac: parsed.subject_key_hmac };
  } catch {
    // Named by its key to whoever asked, so that one bad object never hides or stops the others.
    return "unread";
  }
}

// The entries of the listed keys that the database lacks, read from their objects, at most `room` of them, and the keys
// of those that could not be read.
async function unknownEntries(deps: ScanDeps, keys: string[], room: number) {
  const ids = keys.map(idOf).filter((id): id is string => id !== undefined);
  const entries: Entry[] = [];
  const unread: string[] = [];
  for (const ledgerId of await unknownIds(deps, ids.slice(0, PAGE))) {
    const found = await entryAt(deps, ledgerId);
    if (found === "unread") unread.push(`${LEDGER_FOLDER}${ledgerId}.json`);
    else if (found !== null) entries.push(found);
    if (entries.length >= room) break;
  }
  return { entries, unread };
}

/**
 * The ledger objects the database lacks, up to `limit` (one is enough to know a replay is due), reading only the keys
 * after `after`. `lastKey` is the last key read when every one of them is known: the next scan may start after it.
 */
export async function scanLedger(
  deps: ScanDeps,
  options: { limit?: number; after?: string } = {},
): Promise<{ entries: Entry[]; unread: string[]; lastKey: string | undefined }> {
  const limit = options.limit ?? Number.POSITIVE_INFINITY;
  const found: Entry[] = [];
  const unread: string[] = [];
  let lastKey = options.after;
  let cursor: string | undefined;
  for (let pages = 0; pages < LEDGER_PAGES; pages++) {
    // Only the first page starts after the mark; the following ones follow the cursor.
    const request =
      cursor !== undefined ? { cursor } : options.after !== undefined ? { after: options.after } : {};
    const listed = await deps.ledger.list(LEDGER_FOLDER, request);
    const page = await unknownEntries(deps, listed.keys, limit - found.length);
    found.push(...page.entries);
    unread.push(...page.unread);
    if (found.length >= limit) return { entries: found, unread, lastKey: options.after };
    lastKey = listed.keys.at(-1) ?? lastKey;
    if (listed.next === null) break;
    cursor = listed.next;
  }
  const allKnown = found.length + unread.length === 0;
  return { entries: found, unread, lastKey: allKnown ? lastKey : options.after };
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
}

export interface Ownerless {
  /** The workspaces that have no Owner now, which a replay of a person's erasure can cause. */
  readonly ownerless: string[];
  readonly ownerlessOrganizations: string[];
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

// The pepper a stored digest was made with: null is the one in use, "" says none is known.
type Label = string | null;

async function record(deps: ReplayDeps, entry: Entry, label: Label): Promise<void> {
  await withSystem(deps.pool, "erasure", (tx) =>
    tx.query(`SELECT app.replay_ledger_record($2, $3, $4) ${LABELLED_BY_FIRST}`, [
      label,
      entry.ledgerId,
      entry.kind,
      Buffer.from(entry.hmac, "hex"),
    ]),
  );
}

async function markDeletion(deps: ReplayDeps, one: Candidate, entry: Entry, label: Label): Promise<void> {
  await withSystem(deps.pool, "erasure", (tx) =>
    tx.query(`SELECT app.replay_mark_deletion($2, $3, $4, $5) ${LABELLED_BY_FIRST}`, [
      label,
      one.kind,
      one.subject_id,
      Buffer.from(entry.hmac, "hex"),
      deps.now,
    ]),
  );
}

// The entry that names a subject, under the pepper in use first and then under each one used before.
function entryFor(deps: ReplayDeps, byHmac: Map<string, Entry>, id: string) {
  const current = byHmac.get(deps.subjectHmac(id).toString("hex"));
  if (current !== undefined) return { entry: current, label: null };
  for (const one of deps.older ?? []) {
    const entry = byHmac.get(one.subjectHmac(id).toString("hex"));
    if (entry !== undefined) return { entry, label: one.version };
  }
  return undefined;
}

interface Named extends Due {
  readonly ledgerId: string;
}

// The workspaces and organizations an entry names are purged like any other, objects first; a run takes every batch of
// each. Nothing else that looks due is touched: the copy may show a deletion that was cancelled after the backup, which
// the access replay puts back, and the worker purges what stays due once the restore is finished. A purge that throws is
// returned, so the entry that names it is not recorded as replayed. One that waits is not a failure: the worker asks
// again.
async function purgeNamed(deps: ReplayDeps, named: readonly Named[]) {
  const failed: { ledgerId: string; reason: string }[] = [];
  const onFailure = ({ kind, subject }: { kind: Due["kind"]; subject: string }) => {
    const ledgerId = named.find((one) => one.subject_id === subject)?.ledgerId ?? "-";
    failed.push({ ledgerId, reason: `the purge of ${kind} ${subject} failed; see the log` });
  };
  await purgeSubjects(
    {
      pool: deps.pool,
      storage: deps.storage,
      ledger: deps.ledger,
      now: deps.now,
      onFailure,
      ...(deps.logger ? { logger: deps.logger } : {}),
      ...(deps.revoke ? { revoke: deps.revoke } : {}),
    },
    named,
  );
  return failed;
}

interface Found {
  readonly entry: Entry;
  readonly label: Label;
}

// What one walk of the copy has found: the pepper each entry was named under, and what is left for the purge.
interface Walk {
  readonly byHmac: Map<string, Entry>;
  readonly labels: Map<string, Label>;
  readonly named: Named[];
}

// A workspace or organization is put past its grace, once, for the purge.
async function putPastGrace(deps: ReplayDeps, one: Candidate, { entry, label }: Found, walk: Walk) {
  if (one.kind === "user" || one.kind === "portal_contact") return;
  if (walk.named.some((other) => other.subject_id === one.subject_id)) return;
  walk.labels.set(entry.ledgerId, label);
  await markDeletion(deps, one, entry, label);
  walk.named.push({ kind: one.kind, subject_id: one.subject_id, ledgerId: entry.ledgerId });
}

// A person's own organization goes before them, and only where the ledger names it: the copy may be older than a second
// Owner, so who is in it there proves nothing.
async function markOwnOrganizations(deps: ReplayDeps, userId: string, walk: Walk) {
  for (const id of await personalOrganizations(deps.pool, userId)) {
    const found = entryFor(deps, walk.byHmac, id);
    if (found === undefined || found.entry.kind !== "organization") continue;
    const organization = { sort_key: "", kind: "organization", subject_id: id, workspace_id: null } as const;
    await putPastGrace(deps, organization, found, walk);
  }
}

// A person or contact is erased at once; a workspace or organization is left for the purge.
async function eraseOne(deps: ReplayDeps, one: Candidate, found: Found, walk: Walk) {
  if (one.kind === "user") await markOwnOrganizations(deps, one.subject_id, walk);
  if (one.kind === "user" || one.kind === "portal_contact") return erasePerson(deps, one, found.entry);
  await putPastGrace(deps, one, found, walk);
}

// Erases, or puts past its grace, every subject of the copy that an entry names, and says which pepper named it. The
// workspaces and organizations put past their grace are returned for the purge.
async function eraseNamed(deps: ReplayDeps, byHmac: Map<string, Entry>) {
  const failed: { ledgerId: string; reason: string }[] = [];
  const walk: Walk = { byHmac, labels: new Map(), named: [] };
  for await (const one of candidates(deps)) {
    const found = entryFor(deps, byHmac, one.subject_id);
    if (found === undefined || found.entry.kind !== classOf(one.kind)) continue;
    const { ledgerId } = found.entry;
    walk.labels.set(ledgerId, found.label);
    try {
      await eraseOne(deps, one, found, walk);
    } catch (error) {
      failed.push({ ledgerId, reason: error instanceof Error ? error.message : "failed" });
    }
  }
  return { failed, labels: walk.labels, named: walk.named };
}

/** Erases again every subject the ledger names that the restored database still holds, then records the entries. */
export async function replayLedger(deps: ReplayDeps): Promise<ReplayResult> {
  const { entries, unread } = await scanLedger(deps);
  const reason = "the object cannot be read or is not an entry";
  const unreadable = unread.map((key) => ({ ledgerId: key, reason }));
  if (entries.length === 0) return { replayed: 0, failed: unreadable };
  const byHmac = new Map(entries.map((entry) => [entry.hmac, entry]));
  const { failed, labels, named } = await eraseNamed(deps, byHmac);
  failed.push(...(await purgeNamed(deps, named)));
  const refused = new Set(failed.map((one) => one.ledgerId));
  for (const entry of entries) {
    if (refused.has(entry.ledgerId)) continue;
    const label = labels.get(entry.ledgerId);
    await record(deps, entry, label === undefined ? "" : label);
  }
  return { replayed: entries.length - failed.length, failed: [...failed, ...unreadable] };
}

/**
 * Who has no Owner now: the report names each for the operator to assign. Asked after the access changes too, since one
 * of those may hand a workspace over.
 */
export async function ownerlessSubjects(pool: ReplayDeps["pool"]): Promise<Ownerless> {
  const ids = async (sql: string): Promise<string[]> => {
    const found = await withSystem(pool, "erasure", (tx) => tx.query<{ id: string }>(sql));
    return found.rows.map((row) => row.id);
  };
  return {
    ownerless: await ids("SELECT workspace_id AS id FROM app.replay_ownerless_workspaces()"),
    ownerlessOrganizations: await ids(
      "SELECT organization_id AS id FROM app.replay_ownerless_organizations()",
    ),
  };
}
