import { instantText } from "@shoutory/core/queue";
import { expandRule, type Occurrence, type ParsedRule, parseRule } from "@shoutory/core/time/rrule";
import { withSystem } from "@shoutory/db/context/system";
import type { AppPool } from "@shoutory/db/pool";
import type { Logger } from "../logging/logger.js";

// Every minute each active rule gets the occurrences of its horizon: the later of two occurrences ahead and 14 days. The
// dates are computed here in the rule's zone and handed to a definer that writes nothing when the rule changed since it
// was read. An occurrence that is already past, or closer than the longest dispatch margin of the template's providers,
// is never created: the cursor passes it.

const PAGE_SIZE = 100;
const PER_RULE = 50;
const HORIZON_DAYS = 14;
const MIN_AHEAD = 2;
const DAY_MS = 86_400_000;
const NEVER = "9999-01-01T00:00:00Z";

interface RuleRow {
  id: string;
  workspace_id: string;
  rule: string;
  local_time: string;
  tz: string;
  starts_on: string;
  version: number;
  cursor: string | null;
  provider_ids: string[];
}

const PAGE = `SELECT id, workspace_id, rule, local_time, tz, to_char(starts_on, 'YYYY-MM-DD') AS starts_on, version,
  to_char(last_expanded_local, 'YYYY-MM-DD"T"HH24:MI') AS cursor, provider_ids FROM app.recurrence_rules_page($1, $2, $3)`;
const APPLY = `SELECT created, paused FROM app.recurrence_expand_apply($1, $2, $3, $4::timestamp, $5::timestamp, $6, $7::jsonb, $8, $9)`;

export interface RecurrenceDeps {
  readonly pool: AppPool;
  readonly logger: Logger;
  /** The dispatch margin in seconds of each provider; a provider that is not listed has none. */
  readonly margins: Readonly<Record<string, number>>;
  readonly now: () => Date;
}

interface Outcome {
  created: number;
  paused: boolean;
}

const millis = (instant: string): number => new Date(instant).getTime();
const instantAt = (ms: number): string => instantText(new Date(ms));

const marginOf = (row: RuleRow, margins: RecurrenceDeps["margins"]): number =>
  Math.max(0, ...row.provider_ids.map((id) => (Object.hasOwn(margins, id) ? (margins[id] ?? 0) : 0)));

interface Plan {
  readonly occurrences: Occurrence[];
  readonly next: string | null;
}

// Everything after the cursor up to the horizon. The horizon looks at the occurrences from now, not from the cursor, so
// the two ahead that already exist count and a run that has nothing new adds nothing.
function planOf(rule: ParsedRule, row: RuleRow, now: Date, marginSeconds: number): Plan {
  const from = instantAt(now.getTime() + marginSeconds * 1000);
  const found = expandRule(rule, row.starts_on, row.local_time, row.tz, row.cursor, from, PER_RULE);
  if (found.occurrences.length === 0) return { occurrences: [], next: found.cursor };
  const ahead = expandRule(rule, row.starts_on, row.local_time, row.tz, null, from, MIN_AHEAD).occurrences.at(
    -1,
  );
  const horizon = Math.max(
    now.getTime() + HORIZON_DAYS * DAY_MS,
    ahead === undefined ? 0 : millis(ahead.instant),
  );
  const keep = found.occurrences.filter((one) => millis(one.instant) <= horizon);
  const trimmed = keep.length < found.occurrences.length;
  return { occurrences: keep, next: trimmed ? (keep.at(-1)?.occurrenceLocal ?? row.cursor) : found.cursor };
}

// When the rule next has something to do: its next occurrence comes within the horizon, or one of the two ahead passes.
// A rule with no occurrence left is not read again.
function nextDueOf(rule: ParsedRule, row: RuleRow, cursor: string | null, now: Date, marginSeconds: number) {
  const from = instantAt(now.getTime() + marginSeconds * 1000);
  const next = expandRule(rule, row.starts_on, row.local_time, row.tz, cursor, from, 1);
  const [first] = next.occurrences;
  if (first === undefined) return next.truncated ? instantAt(now.getTime()) : NEVER;
  const planned = expandRule(rule, row.starts_on, row.local_time, row.tz, null, from, PER_RULE).occurrences;
  const lastButOne = planned.filter((one) => cursor !== null && one.occurrenceLocal <= cursor).at(-MIN_AHEAD);
  const passes = lastButOne === undefined ? now.getTime() : millis(lastButOne.instant) - marginSeconds * 1000;
  return instantAt(Math.min(millis(first.instant) - HORIZON_DAYS * DAY_MS, passes));
}

interface Write {
  readonly plan: Plan;
  readonly nextDue: string;
}

async function applyTo(pool: AppPool, row: RuleRow, margin: number, write: Write | null): Promise<Outcome> {
  const plan = write?.plan ?? null;
  const given =
    plan === null
      ? null
      : JSON.stringify(
          plan.occurrences.map((one) => ({
            occurrence_local: one.occurrenceLocal,
            local_due: one.localDue,
            due_at: one.instant,
          })),
        );
  const answer = await withSystem(
    pool,
    "maintenance",
    async (tx) =>
      (
        await tx.query<{ created: number; paused: string | null }>(APPLY, [
          row.workspace_id,
          row.id,
          row.version,
          row.cursor,
          plan?.next ?? null,
          margin,
          given,
          plan === null,
          write?.nextDue ?? null,
        ])
      ).rows[0],
  );
  return { created: answer?.created ?? 0, paused: answer?.paused != null };
}

async function expandOne(deps: RecurrenceDeps, row: RuleRow): Promise<Outcome> {
  const parsed = parseRule(row.rule);
  const margin = marginOf(row, deps.margins);
  if (!parsed.ok) return applyTo(deps.pool, row, margin, null);
  const now = deps.now();
  const plan = planOf(parsed.rule, row, now, margin);
  const nextDue = nextDueOf(parsed.rule, row, plan.next, now, margin);
  const idle = plan.occurrences.length === 0 && plan.next === row.cursor;
  if (idle && millis(nextDue) <= now.getTime()) return { created: 0, paused: false };
  return applyTo(deps.pool, row, margin, { plan, nextDue });
}

export async function expandRecurrences(
  deps: RecurrenceDeps,
): Promise<{ rules: number; created: number; paused: number }> {
  const total = { rules: 0, created: 0, paused: 0 };
  const failures: unknown[] = [];
  let after: string | null = null;
  for (;;) {
    const page: RuleRow[] = await withSystem(
      deps.pool,
      "maintenance",
      async (tx) => (await tx.query<RuleRow>(PAGE, [after, PAGE_SIZE, deps.now()])).rows,
    );
    for (const row of page) {
      total.rules += 1;
      try {
        const outcome = await expandOne(deps, row);
        total.created += outcome.created;
        if (outcome.paused) total.paused += 1;
      } catch (error) {
        failures.push(error);
        deps.logger.error({ err: error, rule: row.id }, "recurrence expansion failed for a rule");
      }
    }
    after = page.at(-1)?.id ?? null;
    if (page.length < PAGE_SIZE) break;
  }
  if (failures.length > 0) throw new AggregateError(failures, "recurrence expansion failed for some rules");
  if (total.created > 0 || total.paused > 0) deps.logger.info(total, "recurrence expansion finished");
  return total;
}
