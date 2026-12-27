import type { TenantTx } from "@shoutory/db/context";
import { withSystem } from "@shoutory/db/context/system";
import type { AppPool } from "@shoutory/db/pool";
import type { Logger } from "../../logging/logger.js";

// Every kind the look knows, in the order they are sent.
export const NOTICE_KINDS = [
  "token_expiry",
  "reconnect_deadline",
  "channel_at_risk",
  "post_published",
  "approval_reminder",
  "needs_human",
  "unverified",
  "held_media",
  "drafts_day_30",
  "feed_failing",
] as const;
// The most candidates of one kind that one look takes, and one tick looks once; the rest wait for the next tick.
const BATCH = 200;
// A published post is told for a day only, so a tick works through many: it looks again while a look names something.
const PUBLISHED_BATCH = 500;
const PUBLISHED_LOOKS = 10;
const ESCALATING = new Set(["needs_human", "unverified"]);

interface Candidate {
  readonly kind: string;
  readonly workspace_id: string;
  readonly subject_id: string;
  readonly level: string;
  readonly step: number;
  readonly vars: Record<string, unknown>;
}

// One candidate is one transaction: the reminder of an unclear post moves first, then every recipient's notice is
// written with its mail. The definers write a notice only once per level, so a crash or a second job repeats nothing.
async function notify(tx: TenantTx, candidate: Candidate): Promise<number> {
  if (ESCALATING.has(candidate.kind)) {
    const moved = await tx.query<{ moved: boolean }>(
      "SELECT app.notice_escalation_advance($1, $2, $3) AS moved",
      [candidate.workspace_id, candidate.subject_id, candidate.step],
    );
    if (!moved.rows[0]?.moved) return 0;
  }
  // The targets are locked before the notices are written, the order every writer of both keeps.
  if (candidate.kind === "post_published")
    await tx.query("SELECT app.notice_published_done($1, $2, $3)", [
      candidate.workspace_id,
      candidate.subject_id,
      candidate.level,
    ]);
  const recipients = await tx.query<{ user_id: string }>(
    "SELECT user_id FROM app.notice_recipients($1, $2, $3)",
    [candidate.workspace_id, candidate.kind, candidate.subject_id],
  );
  let created = 0;
  for (const { user_id: userId } of recipients.rows) {
    const made = await tx.query<{ made: boolean }>(
      "SELECT app.notice_create($1, $2, $3, $4, $5, $6::jsonb) AS made",
      [
        candidate.workspace_id,
        userId,
        candidate.kind,
        candidate.subject_id,
        candidate.level,
        JSON.stringify(candidate.vars),
      ],
    );
    if (made.rows[0]?.made) created += 1;
  }
  return created;
}

export interface NoticeJobOptions {
  readonly pool: AppPool;
  readonly logger: Logger;
}

function failure(error: unknown) {
  const code = (error as { code?: unknown } | null)?.code;
  return {
    error: error instanceof Error ? error.name : "NonError",
    ...(typeof code === "string" ? { errorCode: code } : {}),
  };
}

// What one kind has due, asked in a transaction of its own; a kind whose look fails is logged and gives nothing.
async function dueOf({ pool, logger }: NoticeJobOptions, kind: string): Promise<Candidate[]> {
  try {
    const due = await withSystem(pool, "ledger", (tx) =>
      tx.query<Candidate>("SELECT * FROM app.notice_candidates($1, $2)", [
        kind,
        kind === "post_published" ? PUBLISHED_BATCH : BATCH,
      ]),
    );
    return due.rows;
  } catch (error) {
    logger.error({ kind, ...failure(error) }, "notice look failed");
    return [];
  }
}

async function sendOne({ pool, logger }: NoticeJobOptions, candidate: Candidate): Promise<number> {
  try {
    return await withSystem(pool, "ledger", (tx) => notify(tx, candidate));
  } catch (error) {
    const { kind, subject_id: subject } = candidate;
    logger.error({ kind, subject, ...failure(error) }, "notice failed");
    return 0;
  }
}

async function sendKind(options: NoticeJobOptions, kind: string): Promise<number> {
  const looks = kind === "post_published" ? PUBLISHED_LOOKS : 1;
  let created = 0;
  for (let look = 0; look < looks; look += 1) {
    const due = await dueOf(options, kind);
    if (due.length === 0) break;
    for (const candidate of due) created += await sendOne(options, candidate);
  }
  return created;
}

// Sends what the notice sweep has due. A candidate that fails is logged by id and kind and the others go on.
export async function sendDueNotices(options: NoticeJobOptions): Promise<number> {
  let created = 0;
  for (const kind of NOTICE_KINDS) created += await sendKind(options, kind);
  return created;
}
