import { AUDIT_ACCESS } from "@shoutory/core/audit/access";
import type { SealedSecret } from "@shoutory/core/crypto";
import { pepperDigest, pepperVersion } from "@shoutory/core/crypto/digest";
import type { StorageDriver } from "@shoutory/core/storage";
import { withSystem } from "@shoutory/db/context/system";
import type { AppPool } from "@shoutory/db/pool";
import {
  ACCESS_FOLDER,
  type AccessEntry,
  accessEntrySchema,
  entryId,
  isAsWritten,
  writtenAt,
} from "./access-entry.js";

interface AccessReplayDeps {
  readonly pool: AppPool;
  readonly ledger: StorageDriver;
  readonly pepper: SealedSecret;
  /** Peppers used before: an entry written under one still finds its person. */
  readonly previousPeppers?: readonly SealedSecret[];
}

export interface AccessReport {
  readonly replayed: number;
  /** What the operator still has to look at, one line each. */
  readonly notes: string[];
  readonly failed: { readonly id: string; readonly reason: string }[];
}

const PAGE = 1000;

async function entryKeys(ledger: StorageDriver): Promise<string[]> {
  const found: string[] = [];
  let cursor: string | undefined;
  do {
    const listed = await ledger.list(ACCESS_FOLDER, cursor === undefined ? {} : { cursor });
    found.push(...listed.keys.filter((key) => writtenAt(key) !== undefined));
    cursor = listed.next ?? undefined;
  } while (cursor !== undefined);
  return found.sort();
}

// The keys of the acts the copy's log does not hold: neither the act itself nor an earlier replay of it. The keys say
// which act and when, so only the objects of these are read.
async function missing(deps: AccessReplayDeps): Promise<string[]> {
  const keys = await entryKeys(deps.ledger);
  const [first] = keys;
  if (first === undefined) return [];
  const known = await withSystem(deps.pool, "restore", (tx) =>
    tx.query<{ id: string }>("SELECT id FROM app.restore_access_known($1::uuid[], $2)", [
      keys.map(entryId),
      new Date(writtenAt(first) ?? 0),
    ]),
  );
  const have = new Set(known.rows.map((row) => row.id));
  return keys.filter((key) => !have.has(entryId(key) ?? ""));
}

const peppersOf = (deps: AccessReplayDeps): readonly SealedSecret[] => [
  deps.pepper,
  ...(deps.previousPeppers ?? []),
];

// Why the entry under a key is not done, or null where it is what was written.
function doubt(peppers: ReadonlyMap<string, SealedSecret>, key: string, entry: AccessEntry): string | null {
  const pepper = peppers.get(entry.pepper_version);
  if (!pepper) return `it was written under a pepper that is not loaded (${entry.pepper_version})`;
  return isAsWritten(entry, key, pepper) ? null : "its content or its key is not what was written";
}

// One object that cannot be read, is no entry or is not what was written is named by its key, and the others are
// still read.
async function readEntries(deps: AccessReplayDeps, keys: string[]) {
  const peppers = new Map(peppersOf(deps).map((pepper) => [pepperVersion(pepper), pepper]));
  const entries: AccessEntry[] = [];
  const unread: AccessReport["failed"] = [];
  for (const key of keys) {
    try {
      const stream = await deps.ledger.get(key);
      if (stream === null) continue;
      const entry = accessEntrySchema.parse(JSON.parse(await new Response(stream).text()));
      const reason = doubt(peppers, key, entry);
      if (reason === null) entries.push(entry);
      else unread.push({ id: key, reason });
    } catch (error) {
      const kind = error instanceof Error ? error.name : "failed";
      unread.push({ id: key, reason: `the object cannot be read or is not an entry (${kind})` });
    }
  }
  return { entries, unread };
}

// The account each keyed person of the entries is, for those the copy holds. Where one is not held, every page has
// been read, so `workspaces` then holds each workspace of the copy.
async function accounts(deps: AccessReplayDeps, entries: AccessEntry[]) {
  const peppers = peppersOf(deps);
  const wanted = new Set(entries.flatMap((entry) => (entry.person === null ? [] : [entry.person])));
  const found = new Map<string, string>();
  const workspaces = new Set<string>();
  let after: string | null = null;
  while (wanted.size > found.size) {
    const page = await withSystem(deps.pool, "erasure", (tx) =>
      tx.query<{ sort_key: string; kind: string; subject_id: string }>(
        "SELECT sort_key, kind, subject_id FROM app.replay_candidates($1, $2)",
        [after, PAGE],
      ),
    );
    const last = page.rows[page.rows.length - 1];
    if (!last) break;
    after = last.sort_key;
    for (const row of page.rows) {
      if (row.kind === "workspace") workspaces.add(row.subject_id);
      if (row.kind === "user") keep(found, wanted, peppers, row.subject_id);
    }
  }
  return { people: found, workspaces };
}

function keep(
  found: Map<string, string>,
  wanted: Set<string>,
  peppers: ReturnType<typeof peppersOf>,
  user: string,
) {
  for (const pepper of peppers) {
    const person = pepperDigest(pepper, "access_person", user);
    if (wanted.has(person)) found.set(person, user);
  }
}

const notHandedOn = (workspace: string) =>
  `workspace ${workspace} was handed to another Owner after the backup, to an account this copy does not hold, so ` +
  "its Owner here is the one from the backup";

const where = (entry: AccessEntry): string => entry.workspace_id ?? entry.organization_id ?? "the instance";

// The erasure record of a deletion asked for again names its subject by digest, under the pepper in use now.
function replayData(deps: AccessReplayDeps, entry: AccessEntry): string {
  const deletion = entry.action.endsWith(".deletion_requested") && entry.target !== null;
  const subject = deletion ? pepperDigest(deps.pepper, "erasure_subject", entry.target ?? "") : undefined;
  return JSON.stringify(subject === undefined ? entry.data : { ...entry.data, subject });
}

async function doAgain(
  deps: AccessReplayDeps,
  entry: AccessEntry,
  user: string | null,
): Promise<string | null> {
  const contact = entry.action === "portal.contact_disabled" || entry.action === "portal.contact_enabled";
  const done = await withSystem(deps.pool, "restore", (tx) =>
    contact
      ? tx.query<{ note: string | null }>("SELECT app.restore_access_contact($1, $2, $3, $4) AS note", [
          entry.id,
          entry.action,
          entry.workspace_id,
          entry.target,
        ])
      : tx.query<{ note: string | null }>(
          "SELECT app.restore_access($1, $2, $3, $4, $5, $6, $7, $8::jsonb) AS note",
          [
            entry.id,
            entry.action,
            entry.organization_id,
            entry.workspace_id,
            entry.kind,
            entry.target,
            user,
            replayData(deps, entry),
          ],
        ),
  );
  return done.rows[0]?.note ?? null;
}

async function replayOne(
  deps: AccessReplayDeps,
  entry: AccessEntry,
  user: string | null,
  report: { replayed: number; notes: string[]; failed: AccessReport["failed"] },
): Promise<void> {
  const answer = AUDIT_ACCESS[entry.action];
  const named = `${entry.action} (${entry.kind} ${entry.target ?? user}, in ${where(entry)})`;
  if (answer === "name") report.notes.push(`${named}: changed since the backup, check it`);
  if (answer !== "replay") return;
  try {
    const note = await doAgain(deps, entry, user);
    // Empty: nothing was done, the copy holds neither where the act was done nor needs it done again.
    if (note === "") return;
    report.replayed += 1;
    if (note !== null) report.notes.push(`${named}: ${note}`);
  } catch (error) {
    report.failed.push({ id: entry.id, reason: error instanceof Error ? error.message : "failed" });
  }
}

/**
 * Takes away again, in the order it was taken, the access the restored copy still gives. An entry about a person the
 * copy does not hold is passed over: they were erased, or had no account yet. A handover to such a person is named,
 * unless a later one to a person the copy holds settles the workspace.
 */
export async function replayAccess(deps: AccessReplayDeps): Promise<AccessReport> {
  const { entries, unread } = await readEntries(deps, await missing(deps));
  const { people, workspaces } = await accounts(deps, entries);
  const report = { replayed: 0, notes: [] as string[], failed: unread };
  const unheld = new Set<string>();
  for (const entry of entries) {
    const user = entry.person === null ? null : people.get(entry.person);
    const handed = entry.action === "workspace.owner_transferred" ? entry.workspace_id : null;
    if (user !== undefined) {
      if (handed !== null) unheld.delete(handed);
      await replayOne(deps, entry, user, report);
    } else if (handed !== null && workspaces.has(handed)) unheld.add(handed);
  }
  report.notes.push(...[...unheld].map(notHandedOn));
  return report;
}
