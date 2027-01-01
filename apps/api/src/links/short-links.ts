import type { AuthorizedScope } from "@shoutory/core/authz/scope";
import { type Draft, targetOf } from "@shoutory/core/content";
import type { KeyProvider } from "@shoutory/core/keys";
import { SHORTENER_LIMITS } from "@shoutory/core/links";
import type { TenantTx } from "@shoutory/db/context";
import { callDefiner, definerRefusal } from "../errors/definer-refusal.js";
import type { Refusal } from "../errors/refusal.js";
import type { Scoped } from "../http/define-route.js";
import type { Logger } from "../logging/logger.js";
import { livePost, staleRefusal } from "../posts/preconditions.js";
import {
  checkForSchedule,
  type Providers,
  recordedDraft,
  renderedLinks,
  resolveDraft,
  type ShortUrls,
} from "../posts/resolve.js";
import { openShortener, type ShortenerConfig, type ShortenerFetch, shortenUrl } from "./shortener.js";

// Scheduling a post shortens its links: the frozen text of the version being scheduled carries the short form, the
// draft keeps the long one. The shortener is called between two short transactions, never inside one. A shortener that
// fails leaves the long link and adds a warning; it never stops the post.
export interface LinkDeps {
  readonly fetch: ShortenerFetch;
  readonly keys: KeyProvider;
  readonly logger: Logger;
}

export interface LinkWarning {
  readonly reason: "shortener_failed";
  readonly variant: string;
  readonly count: number;
}

interface Wanted {
  readonly variantId: string;
  readonly target: string;
  readonly urls: string[];
}

interface Plan {
  readonly version: string;
  readonly draft: Draft;
  // Absent when the saved key cannot be used: every link of the post then stays long and is counted as failed.
  readonly config: ShortenerConfig | null;
  readonly known: Map<string, Map<string, string>>;
  readonly wanted: Wanted[];
}

// The refusals the post definers give, built the same way so a client sees one answer whichever side refused first.
function refused(state: "SH409" | "SH422", message: string): Refusal {
  const found = definerRefusal({ code: state, message });
  if (found === undefined) throw new Error(`no definer refusal for ${message}`);
  return found;
}
export const post = (reason: string, state: "SH409" | "SH422" = "SH409") => refused(state, `post: ${reason}`);
const versionChanged = () => post("version_changed");

const ENDED = "('published', 'failed', 'cancelled', 'missed', 'superseded_after_unknown_outcome')";
// A send no worker has taken is planned again, so it does not make its channel busy.
const UNTAKEN = "o.state IN ('pending', 'retry_wait', 'paused', 'blocked_reconnect') AND o.effect = 'none'";

// What the schedule definers refuse for an archived workspace or post, a post in flight or published, and a channel that
// is not connected, asked before any outbound call.
async function requireSchedulable(
  tx: TenantTx,
  workspaceId: string,
  postId: string,
  variantIds: readonly string[] | undefined,
): Promise<void> {
  const found = await tx.query<{
    status: string;
    state: string;
    published: boolean;
    busy: boolean;
    waiting: boolean;
    connection: string;
    workspace_archived: boolean;
  }>(
    `SELECT p.status, v.schedule_state AS state, v.published_at IS NOT NULL AS published, c.connection_state AS connection,
       EXISTS (SELECT 1 FROM app.operations AS o WHERE o.workspace_id = v.workspace_id AND o.variant_id = v.id
         AND o.state NOT IN ${ENDED} AND NOT (${UNTAKEN})) AS busy,
       EXISTS (SELECT 1 FROM app.operations AS o WHERE o.workspace_id = v.workspace_id AND o.variant_id = v.id
         AND ${UNTAKEN}) AS waiting,
       EXISTS (SELECT 1 FROM app.workspaces AS w WHERE w.id = p.workspace_id AND w.archived_at IS NOT NULL)
         AS workspace_archived
     FROM app.posts AS p JOIN app.post_variants AS v ON v.workspace_id = p.workspace_id AND v.post_id = p.id
     JOIN app.channels AS c ON c.workspace_id = v.workspace_id AND c.id = v.channel_id
     WHERE p.workspace_id = $1 AND p.id = $2 AND ($3::uuid[] IS NULL OR v.id = ANY ($3::uuid[]))`,
    [workspaceId, postId, variantIds ?? null],
  );
  const some = (test: (row: (typeof found.rows)[number]) => boolean) => found.rows.some(test);
  if (some((row) => row.workspace_archived)) {
    throw refused("SH409", "workspace_guard: workspace_archived");
  }
  if (some((row) => row.status === "archived")) throw post("post_archived");
  if (some((row) => row.busy || (!row.waiting && (row.state === "held" || row.state === "in_progress")))) {
    throw post("post_in_flight");
  }
  if (some((row) => row.published)) throw post("use_edit");
  if (some((row) => row.connection !== "connected" && row.connection !== "disabled")) {
    throw post("channel_not_connected");
  }
}

async function planOf(
  tx: TenantTx,
  scope: AuthorizedScope,
  input: Input,
  deps: LinkDeps,
): Promise<Plan | null> {
  const { workspaceId } = scope;
  await livePost(tx, scope, input.postId);
  await requireSchedulable(tx, workspaceId, input.postId, input.variantIds);
  const version = await versionToSchedule(tx, workspaceId, input);
  await input.precheck?.(tx, scope);
  const opened = await openShortener(tx, deps.keys, workspaceId);
  if (opened.state === "none") return null;
  if (opened.state === "unusable") deps.logger.warn({ cause: opened.cause }, "shortener key unusable");
  const config = opened.state === "ready" ? opened.config : null;
  const draft = await recordedDraft(tx, workspaceId, input.postId, version);
  const variants = await tx.query<{ id: string; channel_id: string; locale: string | null }>(
    "SELECT id, channel_id, locale FROM app.post_variants WHERE workspace_id = $1 AND post_id = $2",
    [workspaceId, input.postId],
  );
  const idOf = new Map(variants.rows.map((row) => [targetOf(row), row.id]));
  const picked = new Set(
    variants.rows.filter((row) => !input.variantIds || input.variantIds.includes(row.id)).map(targetOf),
  );
  const rows = await tx.query<{ variant_id: string; original: string; shortened: string }>(
    "SELECT variant_id, original, shortened FROM app.short_links WHERE workspace_id = $1 AND post_id = $2",
    [workspaceId, input.postId],
  );
  const known = new Map<string, Map<string, string>>();
  for (const row of rows.rows) {
    known.set(row.variant_id, (known.get(row.variant_id) ?? new Map()).set(row.original, row.shortened));
  }
  const links = await renderedLinks(tx, workspaceId, draft, input.providers);
  const wanted = [...links].flatMap(([target, urls]): Wanted[] => {
    const variantId = idOf.get(target);
    const missing = urls.filter((url) => !known.get(variantId ?? "")?.has(url));
    return variantId === undefined || !picked.has(target) || missing.length === 0
      ? []
      : [{ variantId, target, urls: missing }];
  });
  return { version, draft, config, known, wanted };
}

interface Outcome {
  readonly shorts: Map<string, string>;
  readonly failed: Map<string, number>;
}

// One call at a time, at most ten distinct links and fifteen seconds for the post; a link past either stays long. Each
// call may take the shorter of its own limit and what is left of the post's time.
async function callShortener(plan: Plan, deps: LinkDeps, now: () => Date): Promise<Outcome> {
  const distinct = [...new Set(plan.wanted.flatMap((one) => one.urls))];
  const shorts = new Map<string, string>();
  const started = now().getTime();
  const { config } = plan;
  const callable = config === null ? [] : distinct.slice(0, SHORTENER_LIMITS.urlsPerPost);
  for (const url of callable) {
    const left = SHORTENER_LIMITS.totalDeadlineMs - (now().getTime() - started);
    if (config === null || left <= 0) break;
    const timeoutMs = Math.min(SHORTENER_LIMITS.callTimeoutMs, left);
    const answered = await shortenUrl(config, deps.fetch, url, { timeoutMs, logger: deps.logger });
    if (answered.verdict === "ok") shorts.set(url, answered.shortUrl);
  }
  const failed = new Map(
    plan.wanted.map((one) => [one.variantId, one.urls.filter((url) => !shorts.has(url)).length]),
  );
  return { shorts, failed };
}

interface Input {
  readonly postId: string;
  readonly variantIds: readonly string[] | undefined;
  readonly providers: Providers;
  readonly now: () => Date;
  /** What the write itself would refuse before it changes anything (a due time), asked before any outbound call. */
  readonly precheck?: (tx: TenantTx, scope: AuthorizedScope) => Promise<void>;
  /** The version the sender read, when they sent one: another one is a 412, before any link is shortened. */
  readonly sent?: string | undefined;
}

// The version to schedule, refused when it is not the one the sender read.
async function versionToSchedule(tx: TenantTx, workspaceId: string, input: Input): Promise<string> {
  const version = await checkForSchedule(tx, workspaceId, input.postId, input.variantIds, input.providers);
  if (input.sent !== undefined && version !== input.sent) throw staleRefusal(version);
  return version;
}

async function recordLinks(
  tx: TenantTx,
  scope: AuthorizedScope,
  plan: Plan,
  outcome: Outcome,
  postId: string,
) {
  for (const one of plan.wanted) {
    const links = one.urls.flatMap((original) => {
      const shortened = outcome.shorts.get(original);
      return shortened === undefined ? [] : [{ original, shortened }];
    });
    if (links.length === 0) continue;
    await callDefiner(tx, "SELECT app.short_link_record($1, $2, $3, $4::jsonb) AS written", [
      scope.workspaceId,
      postId,
      one.variantId,
      JSON.stringify(links),
    ]);
  }
}

function shortUrlsOf(plan: Plan, outcome: Outcome, targetOfVariant: Map<string, string>): ShortUrls {
  const byTarget = new Map<string, Map<string, string>>();
  for (const [variantId, urls] of plan.known) {
    const target = targetOfVariant.get(variantId);
    if (target !== undefined) byTarget.set(target, new Map(urls));
  }
  for (const one of plan.wanted) {
    const merged = byTarget.get(one.target) ?? new Map<string, string>();
    for (const url of one.urls) {
      const short = outcome.shorts.get(url);
      if (short !== undefined) merged.set(url, short);
    }
    byTarget.set(one.target, merged);
  }
  return byTarget;
}

async function storedHash(tx: TenantTx, scope: AuthorizedScope, postId: string, version: string) {
  const found = await tx.query<{ snapshot_hash: Buffer }>(
    "SELECT snapshot_hash FROM app.post_versions WHERE workspace_id = $1 AND post_id = $2 AND id = $3",
    [scope.workspaceId, postId, version],
  );
  return found.rows[0]?.snapshot_hash;
}

// The version to schedule: the current one, or a new one whose frozen text holds the short links.
async function shortenedVersion(
  tx: TenantTx,
  scope: AuthorizedScope,
  input: Input,
  plan: Plan,
  outcome: Outcome,
): Promise<string> {
  const targets = await tx.query<{ id: string; channel_id: string; locale: string | null }>(
    "SELECT id, channel_id, locale FROM app.post_variants WHERE workspace_id = $1 AND post_id = $2",
    [scope.workspaceId, input.postId],
  );
  const shorts = shortUrlsOf(plan, outcome, new Map(targets.rows.map((row) => [row.id, targetOf(row)])));
  if (shorts.size === 0) return plan.version;
  const args = [scope.workspaceId, plan.draft, input.providers, input.now()] as const;
  const plain = await resolveDraft(tx, ...args, { postId: input.postId });
  const short = await resolveDraft(tx, ...args, { postId: input.postId, shortUrls: shorts });
  const stored = await storedHash(tx, scope, input.postId, plan.version);
  if (short.hash.equals(plain.hash) || (stored !== undefined && short.hash.equals(stored)))
    return plan.version;
  const saved = await callDefiner<{ outcome: string; version_id: string }>(
    tx,
    "SELECT * FROM app.post_save($1, $2, $3, $4::jsonb, $5)",
    [scope.workspaceId, input.postId, plan.version, JSON.stringify(short.snapshot), short.hash],
  );
  if (saved.outcome !== "ok") throw versionChanged();
  return saved.version_id;
}

/**
 * Runs `write` with the version to schedule, after the post's links are shortened when the workspace has a shortener.
 * `write` runs in the same transaction as the version write and the link rows, so a refusal of the schedule leaves
 * none of them behind. A version that moved while the shortener answered is a 409 `version_changed`.
 */
export async function withShortLinks<T>(
  scoped: Scoped,
  deps: LinkDeps | undefined,
  input: Input,
  write: (tx: TenantTx, scope: AuthorizedScope, version: string, warnings: LinkWarning[]) => Promise<T>,
  options?: { readonly answer: true },
): Promise<{ result: T; warnings: LinkWarning[] }> {
  const plan = deps ? await scoped(false, (tx, scope) => planOf(tx, scope, input, deps)) : null;
  if (plan === null || !deps) {
    const result = await scoped(
      true,
      async (tx, scope) => {
        await livePost(tx, scope, input.postId);
        const version = await versionToSchedule(tx, scope.workspaceId, input);
        return write(tx, scope, version, []);
      },
      options,
    );
    return { result, warnings: [] };
  }
  const outcome =
    plan.wanted.length === 0
      ? { shorts: new Map(), failed: new Map() }
      : await callShortener(plan, deps, input.now);
  // Known before the write, so the answer a retried request replays names them too.
  const warnings = [...outcome.failed]
    .filter(([, count]) => count > 0)
    .map(([variant, count]): LinkWarning => ({ reason: "shortener_failed", variant, count }));
  const result = await scoped(
    true,
    async (tx, scope) => {
      const current = await versionToSchedule(tx, scope.workspaceId, input);
      if (current !== plan.version) throw versionChanged();
      // The post row lock comes first, with the version write, then the link rows, then the schedule.
      const version = await shortenedVersion(tx, scope, input, plan, outcome);
      await recordLinks(tx, scope, plan, outcome, input.postId);
      return write(tx, scope, version, warnings);
    },
    options,
  );
  return { result, warnings };
}
