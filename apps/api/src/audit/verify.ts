import {
  type AuditKeys,
  checkHeadSignature,
  headObjectBody,
  headObjectKey,
  isUtcDay,
  lastClosableDay,
  parseAuditKeys,
} from "@shoutory/core/audit/signing";
import type { StorageDriver } from "@shoutory/core/storage";
import { type TenantCtx, type TenantTx, withTenant } from "@shoutory/db/context";
import type { AppPool } from "@shoutory/db/pool";

type DayState =
  | "verified"
  | "open"
  | "unsigned"
  | "empty"
  | "broken"
  | "rows_missing"
  | "head_missing"
  | "signature_invalid"
  | "signature_missing"
  | "key_unknown"
  | "object_missing"
  | "object_mismatch";

export interface DayAnswer {
  readonly day: string;
  readonly state: DayState;
  readonly firstBrokenId?: string;
}

export type RefusalCode = "range_invalid" | "range_too_long" | "outside_retention";

export class AuditVerifyRefusal extends Error {
  constructor(
    readonly code: RefusalCode,
    message: string,
  ) {
    super(message);
    this.name = "AuditVerifyRefusal";
  }
}

const MAX_VERIFY_DAYS = 31;
const DAY_MS = 86_400_000;
const OBJECT_READ_BYTES = 8_192;

const toMs = (day: string): number => Date.parse(`${day}T00:00:00Z`);

/** Every UTC day from `from` to `to`, both included; a range that is malformed, reversed or over 31 days is refused. */
function daysBetween(from: string, to: string): string[] {
  if (!isUtcDay(from) || !isUtcDay(to) || toMs(from) > toMs(to)) {
    throw new AuditVerifyRefusal("range_invalid", "the range is not a pair of days in order");
  }
  const count = (toMs(to) - toMs(from)) / DAY_MS + 1;
  if (count > MAX_VERIFY_DAYS) {
    throw new AuditVerifyRefusal("range_too_long", `a verification covers at most ${MAX_VERIFY_DAYS} days`);
  }
  return Array.from({ length: count }, (_, n) =>
    new Date(toMs(from) + n * DAY_MS).toISOString().slice(0, 10),
  );
}

export interface DayFacts {
  readonly day: string;
  readonly has_head: boolean;
  readonly head_hex: string | null;
  readonly signature: Buffer | null;
  readonly key_id: string | null;
  readonly has_rows: boolean;
  readonly first_broken: string | null;
}

/** The database facts of each day, read in one transaction; nothing outside the database is touched here. */
export async function readDayFacts(
  tx: TenantTx,
  workspaceId: string,
  from: string,
  to: string,
  now: Date,
): Promise<DayFacts[]> {
  const days = daysBetween(from, to);
  const cutoff = await tx.query<{ cutoff: string | null }>(
    "SELECT app.audit_retention_cutoff($1, $2)::text AS cutoff",
    [workspaceId, now],
  );
  const first = cutoff.rows[0]?.cutoff;
  if (!first || (days[0] as string) < first) {
    throw new AuditVerifyRefusal("outside_retention", "a day is outside the retention window");
  }
  const facts: DayFacts[] = [];
  for (const day of days) {
    const found = await tx.query<Omit<DayFacts, "day">>(
      `SELECT has_head, encode(head_hash, 'hex') AS head_hex, signature, key_id, has_rows, first_broken
       FROM app.audit_verify_day($1, $2::date)`,
      [workspaceId, day],
    );
    facts.push({ day, ...(found.rows[0] as Omit<DayFacts, "day">) });
  }
  return facts;
}

async function readObject(storage: StorageDriver, key: string): Promise<string | null> {
  const stream = await storage.get(key, { start: 0, end: OBJECT_READ_BYTES - 1 });
  return stream === null ? null : await new Response(stream).text();
}

interface Judge {
  readonly workspaceId: string;
  readonly storage: StorageDriver;
  readonly keys: AuditKeys;
  readonly now: Date;
}

function judgeDatabase(f: DayFacts, hasObject: boolean): DayAnswer | undefined {
  if (!f.has_head) return { day: f.day, state: hasObject || f.has_rows ? "head_missing" : "empty" };
  if (!f.has_rows) return { day: f.day, state: "rows_missing" };
  if (f.first_broken) return { day: f.day, state: "broken", firstBrokenId: f.first_broken };
  return undefined;
}

async function judgeDay(j: Judge, f: DayFacts): Promise<DayAnswer> {
  const object = await readObject(j.storage, headObjectKey(j.workspaceId, f.day));
  const early = judgeDatabase(f, object !== null);
  if (early) return early;
  if (f.signature === null) {
    if (object !== null) return { day: f.day, state: "signature_missing" };
    return { day: f.day, state: f.day > lastClosableDay(j.now) ? "open" : "unsigned" };
  }
  const facts = {
    chain: j.workspaceId,
    day: f.day,
    headHashHex: f.head_hex as string,
    keyId: f.key_id as string,
  };
  const check = checkHeadSignature(j.keys, facts, f.signature);
  if (check === "unknown_key") return { day: f.day, state: "key_unknown" };
  if (check === "invalid") return { day: f.day, state: "signature_invalid" };
  if (object === null) return { day: f.day, state: "object_missing" };
  const same = object === headObjectBody(facts, f.signature);
  return { day: f.day, state: same ? "verified" : "object_mismatch" };
}

/** Judges each day against its signature and the object outside the database. */
export async function judgeDays(deps: Judge, facts: readonly DayFacts[]): Promise<DayAnswer[]> {
  const answers: DayAnswer[] = [];
  for (const f of facts) answers.push(await judgeDay(deps, f));
  return answers;
}

interface VerifyDeps {
  readonly pool: AppPool;
  readonly ctx: TenantCtx;
  readonly storage: StorageDriver;
  readonly env: NodeJS.ProcessEnv;
  readonly now: Date;
}

/** Verifies a range of one workspace's days for a caller whose context is given. */
export async function verifyAuditDays(deps: VerifyDeps, from: string, to: string): Promise<DayAnswer[]> {
  const workspaceId = deps.ctx.writeWorkspaceId ?? deps.ctx.workspaceIds?.[0];
  if (!workspaceId) throw new Error("verifyAuditDays needs a workspace in the context");
  const facts = await withTenant(deps.pool, deps.ctx, (tx) =>
    readDayFacts(tx, workspaceId, from, to, deps.now),
  );
  return judgeDays(
    { workspaceId, storage: deps.storage, keys: parseAuditKeys(deps.env), now: deps.now },
    facts,
  );
}
