import type { AuthorizedScope } from "@shoutory/core/authz/scope";
import { type Slot, slotsOf } from "@shoutory/core/queue";
import type { TenantTx } from "@shoutory/db/context";
import type { HealthProvider } from "../channels/health.js";
import { channelManifest, type StoredLimits, storedLimitsOf } from "../channels/stored-limits.js";
import { outcomeOfPost, REMOVED, titleOf } from "../mcp/outcome.js";
import type { Outcome } from "../mcp/result.js";
import { CHANGED_SINCE, leftByPerson, POST_TEXT, speaks } from "../posts/page.js";
import { freeSlots, type QueueRow, readQueues } from "../queue/queues.js";
import { type AttentionInput, type AttentionItem, attentionOf, EXPIRY_DAYS } from "./attention.js";

export type ContextPart =
  | "channels"
  | "queues"
  | "approvals"
  | "needs_a_person"
  | "labels"
  | "campaigns"
  | "outcomes"
  | "notes"
  | "brand_kit"
  | "attention";

type Providers = Readonly<Record<string, Pick<HealthProvider, "manifest">>>;

const LIST_BOUND = 50;
const POST_LIST_BOUND = 20;
const TITLE_CHARS = 140;
const OPEN_SLOT_DAYS = 14;
const OPEN_SLOTS_PER_QUEUE = 20;
const DAY_MS = 86_400_000;
const NEEDS_PERSON_STATUSES = ["failed", "missed", "needs_attention", "partially_published"];
const OUTCOME_STATUSES = ["published", "partially_published", "failed", "missed"];

interface ChannelEntry {
  id: string;
  name: string;
  network: string;
  state: string;
  limits: Record<string, number>;
}
interface PostEntry {
  post_id: string;
  title: string;
  state: string;
  outcome: Outcome;
  next_step: string;
}
interface OutcomeEntry extends PostEntry {
  published: number;
  targets: number;
  at: string;
}
export interface WorkspaceContext {
  channels?: ChannelEntry[];
  queues?: { id: string; name: string; tz: string; paused: boolean; open_slots: string[] }[];
  approvals?: { post_id: string; title: string; waiting_since: string }[];
  needs_a_person?: PostEntry[];
  labels?: { id: string; name: string }[];
  campaigns?: { id: string; name: string }[];
  outcomes?: OutcomeEntry[];
  notes?: { text: string; version: number };
  brand_kit?: BrandKit;
  attention?: AttentionItem[];
  /** The lists that held more than their bound; each shows its first entries only. */
  truncated?: string[];
}

interface Reader {
  readonly tx: TenantTx;
  readonly workspace: string;
  readonly now: Date;
  readonly cut: Set<string>;
}

// The text that goes out for the post, cut in the database so a long text never travels.
const EXCERPT = `left(${POST_TEXT}, 600)`;

// Each target of a post: the state of its latest send (else its schedule state), whether that send has a read-back, and
// whether the network accepted it and still holds it.
const TARGETS = `(SELECT coalesce(jsonb_agg(jsonb_build_object('state', coalesce(o.state, s.schedule_state),
      'presence', s.presence, 'published', s.published_at IS NOT NULL,
      'verified', coalesce(o.state = 'published' AND EXISTS (SELECT 1 FROM app.operation_evidence AS e
        WHERE e.workspace_id = o.workspace_id AND e.operation_id = o.id AND e.level = 'read_back'), false))
    ORDER BY s.id), '[]'::jsonb)
  FROM app.post_variants AS s
  LEFT JOIN LATERAL (SELECT x.id, x.workspace_id, x.state FROM app.operations AS x
    WHERE x.workspace_id = s.workspace_id AND x.variant_id = s.id AND ${speaks("x")}
    ORDER BY x.created_at DESC, x.id DESC LIMIT 1) AS o ON true
  WHERE s.workspace_id = p.workspace_id AND s.post_id = p.id)`;

// Every part of `p` that did not go out is one a person left: nothing about it is asked again.
const unsentOf = (p: string, left: string) => `EXISTS (SELECT 1 FROM app.post_variants AS s
    JOIN app.operations AS x ON x.workspace_id = s.workspace_id AND x.variant_id = s.id AND x.kind = 'publish'
      AND x.state IN ('failed', 'missed') AND ${left}
  WHERE s.workspace_id = ${p}.workspace_id AND s.post_id = ${p}.id AND ${speaks("x")})`;
const ALL_LEFT = `(${unsentOf("p", leftByPerson("x"))} AND NOT ${unsentOf("p", `NOT ${leftByPerson("x")}`)})`;

const NEEDS_PERSON = `
  SELECT p.id, p.status, p.updated_at, ${EXCERPT} AS excerpt, ${TARGETS} AS targets
  FROM app.posts AS p
  WHERE p.workspace_id = $1 AND p.deleted_at IS NULL AND ((p.status = ANY ($2::text[])
      AND NOT (p.status = 'partially_published' AND ${ALL_LEFT})) OR EXISTS (
    SELECT 1 FROM app.post_variants AS s, LATERAL (SELECT x.state FROM app.operations AS x
      WHERE x.workspace_id = s.workspace_id AND x.variant_id = s.id AND ${speaks("x")}
      ORDER BY x.created_at DESC, x.id DESC LIMIT 1) AS o
    WHERE s.workspace_id = p.workspace_id AND s.post_id = p.id AND o.state IN ('needs_human', 'unknown_external_state'))
    OR EXISTS (SELECT 1 FROM app.post_variants AS h
      WHERE h.workspace_id = p.workspace_id AND h.post_id = p.id AND h.restore_held_at IS NOT NULL))
  ORDER BY p.updated_at DESC, p.id DESC LIMIT ${POST_LIST_BOUND + 1}`;

// An outcome is dated by the latest time one of its targets was published; a post never published (failed, missed)
// is dated by its last change.
const HAPPENED_AT = `coalesce((SELECT max(coalesce(x.settled_at, x.updated_at)) FROM app.post_variants AS s
  JOIN app.operations AS x ON x.workspace_id = s.workspace_id AND x.variant_id = s.id AND x.state = 'published'
  WHERE s.workspace_id = p.workspace_id AND s.post_id = p.id), p.updated_at)`;

const OUTCOMES = `
  SELECT p.id, p.status, p.updated_at, ${HAPPENED_AT} AS happened_at, ${EXCERPT} AS excerpt, ${TARGETS} AS targets
  FROM app.posts AS p
  WHERE p.workspace_id = $1 AND p.deleted_at IS NULL AND p.status = ANY ($2::text[])
  ORDER BY happened_at DESC, p.id DESC LIMIT ${POST_LIST_BOUND + 1}`;

const APPROVALS = `
  SELECT r.post_id, r.created_at, ${EXCERPT} AS excerpt
  FROM app.approval_requests AS r
  JOIN app.posts AS p ON p.workspace_id = r.workspace_id AND p.id = r.post_id
  WHERE r.workspace_id = $1 AND r.state = 'open' AND p.deleted_at IS NULL
  ORDER BY r.created_at, r.id LIMIT ${POST_LIST_BOUND + 1}`;

// The posts whose request ended because nobody may decide it: one to publish while it is the newest of those and a
// channel still waits, one to edit or delete while it is the newest of all and no change has gone through since.
const UNAPPROVABLE = `
  SELECT r.post_id, r.created_at, ${EXCERPT} AS excerpt
  FROM app.approval_requests AS r
  JOIN app.posts AS p ON p.workspace_id = r.workspace_id AND p.id = r.post_id
  WHERE r.workspace_id = $1 AND r.state = 'no_eligible_approver' AND p.deleted_at IS NULL
    AND NOT EXISTS (SELECT 1 FROM app.approval_requests AS n
      WHERE n.workspace_id = r.workspace_id AND n.post_id = r.post_id
        AND (r.kind IN ('edit', 'delete') OR n.kind IN ('publish', 'budget'))
        AND (n.created_at, n.id) > (r.created_at, r.id))
    AND CASE WHEN r.kind IN ('publish', 'budget')
      THEN EXISTS (SELECT 1 FROM app.post_variants AS v
        WHERE v.workspace_id = r.workspace_id AND v.post_id = r.post_id AND v.schedule_state = 'needs_approval')
      ELSE NOT ${CHANGED_SINCE} END
  ORDER BY r.created_at, r.id LIMIT ${POST_LIST_BOUND + 1}`;

interface PostRow {
  id: string;
  status: string;
  updated_at: Date;
  happened_at?: Date;
  excerpt: string | null;
  targets: { state: string; verified: boolean; presence: string; published: boolean }[];
}

function bounded<T>(reader: Reader, name: string, rows: T[], bound: number): T[] {
  if (rows.length <= bound) return rows;
  reader.cut.add(name);
  return rows.slice(0, bound);
}

const postEntry = (row: PostRow): PostEntry => ({
  post_id: row.id,
  title: titleOf(row.excerpt, TITLE_CHARS),
  state: row.status,
  ...outcomeOfPost(row.status, row.targets),
});

async function readChannels(reader: Reader, providers: Providers) {
  const found = await reader.tx.query<{
    id: string;
    provider_id: string;
    connection_state: string;
    name: string;
  }>(
    `SELECT id, provider_id, connection_state, coalesce(nickname, display_name) AS name FROM app.channels
      WHERE workspace_id = $1 AND connection_state <> 'disconnected' ORDER BY id LIMIT ${LIST_BOUND + 1}`,
    [reader.workspace],
  );
  const rows = bounded(reader, "channels", found.rows, LIST_BOUND);
  const ids = rows.map((row) => row.id);
  const stored = await storedLimitsOf(reader.tx, reader.workspace, ids);
  return rows.map(
    (row): ChannelEntry => ({
      id: row.id,
      name: row.name,
      network: row.provider_id,
      state: row.connection_state,
      limits: limitsOf(providers, row.provider_id, stored.get(row.id)),
    }),
  );
}

// Own keys only: a provider id read from a row is never looked up on the prototype.
function limitsOf(providers: Providers, provider: string, stored?: StoredLimits): Record<string, number> {
  const manifest = Object.hasOwn(providers, provider) ? providers[provider]?.manifest : undefined;
  if (!manifest) return {};
  return Object.fromEntries(
    Object.entries(channelManifest(manifest, stored).limits).map(([name, limit]) => [name, limit.value]),
  );
}

async function readExpiring(reader: Reader) {
  const found = await reader.tx.query<{ channel_id: string; access_expires_at: Date }>(
    "SELECT channel_id, access_expires_at FROM app.workspace_channels_expiring($1, $2, $3)",
    [reader.workspace, reader.now, EXPIRY_DAYS],
  );
  return found.rows;
}

// Only the claims of the queues that are read, inside the window, in slot order: each queue holds at most a few
// slots a day, so no cut is needed and none can hide a claim.
async function readClaims(reader: Reader, queues: readonly QueueRow[]) {
  const found = await reader.tx.query<{ queue_id: string; slot_at: Date }>(
    `SELECT queue_id, slot_at FROM app.queue_slot_claims
      WHERE workspace_id = $1 AND queue_id = ANY ($3::uuid[]) AND slot_at > $2::timestamptz - interval '1 day'
        AND slot_at <= $2::timestamptz + interval '8 days' ORDER BY queue_id, slot_at`,
    [reader.workspace, reader.now, queues.map((queue) => queue.id)],
  );
  const by = new Map<string, Date[]>();
  for (const row of found.rows) by.set(row.queue_id, [...(by.get(row.queue_id) ?? []), row.slot_at]);
  return by;
}

async function openSlotsOf(reader: Reader, queue: QueueRow): Promise<string[]> {
  const until = reader.now.getTime() + OPEN_SLOT_DAYS * DAY_MS;
  const free = await freeSlots(reader.tx, reader.workspace, queue, reader.now);
  return free.filter((slot) => Date.parse(slot) <= until).slice(0, OPEN_SLOTS_PER_QUEUE);
}

async function readPosts(reader: Reader, sql: string, statuses: string[]) {
  const found = await reader.tx.query<PostRow>(sql, [reader.workspace, statuses]);
  return found.rows;
}

async function readNamed(reader: Reader, table: "labels" | "campaigns") {
  const found = await reader.tx.query<{ id: string; name: string }>(
    `SELECT id, name FROM app.${table} WHERE workspace_id = $1${table === "campaigns" ? " AND archived_at IS NULL" : ""}
      ORDER BY name, id LIMIT ${LIST_BOUND + 1}`,
    [reader.workspace],
  );
  return bounded(reader, table, found.rows, LIST_BOUND);
}

async function readNotes(reader: Reader) {
  const found = await reader.tx.query<{ body: string; version: number }>(
    "SELECT body, version FROM app.workspace_notes WHERE workspace_id = $1",
    [reader.workspace],
  );
  const row = found.rows[0];
  return { text: row?.body ?? "", version: row?.version ?? 1 };
}

export interface BrandKit {
  banned_words: string[];
  version: number;
}

/** The workspace's words to avoid; a workspace that has saved none reads as version 1. */
export async function readBrandKit(tx: TenantTx, workspace: string): Promise<BrandKit> {
  const found = await tx.query<{ banned_words: string[]; version: number }>(
    "SELECT banned_words, version FROM app.brand_kits WHERE workspace_id = $1",
    [workspace],
  );
  return found.rows[0] ?? { banned_words: [], version: 1 };
}

const slotsOfRow = (queue: QueueRow): Slot[] => slotsOf(queue.slots);

/**
 * What a person or an agent needs to know about a workspace: the parts asked for, each bounded. The attention list
 * always reads the queues, approvals and posts it needs, and reads channels only when the channel part is allowed.
 */
export async function readWorkspaceContext(
  tx: TenantTx,
  scope: AuthorizedScope,
  now: Date,
  parts: ReadonlySet<ContextPart>,
  providers: Providers,
): Promise<WorkspaceContext> {
  const reader: Reader = { tx, workspace: scope.workspaceId, now, cut: new Set() };
  const attention = parts.has("attention");
  const wanted = (part: ContextPart) => parts.has(part) || attention;
  const queues = wanted("queues") ? await readQueues(tx, reader.workspace) : [];
  const sources: Sources = {
    channels: parts.has("channels") ? await readChannels(reader, providers) : undefined,
    queues,
    claims: attention ? await readClaims(reader, queues) : new Map(),
    approvals: wanted("approvals") ? await readWaiting(reader, APPROVALS) : [],
    unapprovable: attention ? await readWaiting(reader, UNAPPROVABLE) : [],
    needsPerson: wanted("needs_a_person")
      ? bounded(
          reader,
          "needs_a_person",
          await readPosts(reader, NEEDS_PERSON, NEEDS_PERSON_STATUSES),
          POST_LIST_BOUND,
        )
      : [],
  };
  const result = await shownParts(reader, parts, sources);
  if (attention) result.attention = attentionOf(await attentionInput(reader, sources));
  if (reader.cut.size > 0) result.truncated = [...reader.cut].sort();
  return result;
}

interface Sources {
  channels: ChannelEntry[] | undefined;
  queues: QueueRow[];
  claims: Map<string, Date[]>;
  approvals: WaitingRow[];
  unapprovable: WaitingRow[];
  needsPerson: PostRow[];
}

type WaitingRow = { post_id: string; created_at: Date; excerpt: string | null };

async function readWaiting(reader: Reader, sql: string): Promise<WaitingRow[]> {
  const found = await reader.tx.query<WaitingRow>(sql, [reader.workspace]);
  return bounded(reader, "approvals", found.rows, POST_LIST_BOUND);
}

const waitingOf = (row: WaitingRow) => ({
  post_id: row.post_id,
  title: titleOf(row.excerpt, TITLE_CHARS),
  created_at: row.created_at,
});

async function shownParts(
  reader: Reader,
  parts: ReadonlySet<ContextPart>,
  from: Sources,
): Promise<WorkspaceContext> {
  const result: WorkspaceContext = {};
  if (from.channels) result.channels = from.channels;
  if (parts.has("queues")) {
    result.queues = await Promise.all(
      from.queues.map(async (queue) => ({
        id: queue.id,
        name: queue.name,
        tz: queue.tz,
        paused: queue.paused,
        open_slots: queue.paused ? [] : await openSlotsOf(reader, queue),
      })),
    );
  }
  if (parts.has("approvals")) {
    result.approvals = from.approvals.map((row) => ({
      post_id: row.post_id,
      title: titleOf(row.excerpt, TITLE_CHARS),
      waiting_since: row.created_at.toISOString(),
    }));
  }
  if (parts.has("needs_a_person")) result.needs_a_person = from.needsPerson.map(postEntry);
  if (parts.has("labels")) result.labels = await readNamed(reader, "labels");
  if (parts.has("campaigns")) result.campaigns = await readNamed(reader, "campaigns");
  if (parts.has("outcomes")) result.outcomes = await readOutcomes(reader);
  if (parts.has("notes")) result.notes = await readNotes(reader);
  if (parts.has("brand_kit")) result.brand_kit = await readBrandKit(reader.tx, reader.workspace);
  return result;
}

async function readOutcomes(reader: Reader): Promise<OutcomeEntry[]> {
  const rows = bounded(
    reader,
    "outcomes",
    await readPosts(reader, OUTCOMES, OUTCOME_STATUSES),
    POST_LIST_BOUND,
  );
  return rows.map((row) => ({
    ...postEntry(row),
    published: row.targets.filter((target) => target.published && !REMOVED.has(target.presence)).length,
    targets: row.targets.length,
    at: (row.happened_at ?? row.updated_at).toISOString(),
  }));
}

async function attentionInput(reader: Reader, from: Sources): Promise<AttentionInput> {
  return {
    now: reader.now,
    channels: from.channels?.map(({ id, name, state }) => ({ id, name, state })),
    expiring: from.channels ? await readExpiring(reader) : [],
    queues: from.queues.map((queue) => ({
      id: queue.id,
      name: queue.name,
      tz: queue.tz,
      paused: queue.paused,
      slots: slotsOfRow(queue),
      claimed: from.claims.get(queue.id) ?? [],
    })),
    approvals: from.approvals.map(waitingOf),
    unapprovable: from.unapprovable.map(waitingOf),
    needsPerson: from.needsPerson.map((row) => ({
      post_id: row.id,
      title: titleOf(row.excerpt, TITLE_CHARS),
      updated_at: row.updated_at,
    })),
  };
}
