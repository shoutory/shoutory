import { type Draft, typeFor } from "@shoutory/core/content";
import { type Cells, COLUMNS } from "@shoutory/core/import/columns";
import {
  type RowContext,
  type RowIssue,
  type RowValue,
  typeSettings,
  validateRow,
} from "@shoutory/core/import/row";
import type { TenantTx } from "@shoutory/db/context";
import { z } from "zod";
import { Refusal } from "../../errors/refusal.js";
import { workspaceDue } from "../operations/operations.js";
import { checkVariants, type Providers, readyMediaOf, resolveDraft } from "../posts/resolve.js";

// What is wrong with one row: a reason code, the column it is about, and the form a date or time must have.
export interface Issue {
  reason: string;
  column: string;
  form?: string;
  rule?: string;
  /** The channel and the number of files it takes, when a row names too many. */
  channel_id?: string;
  limit?: number;
  /** The values a setting takes, when a row gives another. */
  allowed?: string[];
}

/** One element of the `rows` argument of the commit definer. */
interface CommitItem {
  row_no: number;
  snapshot: unknown;
  snapshot_hash: string;
  variants: { channel_id: string; due_at: string; local_due: string; due_tz: string; fold: string | null }[];
  media_ids: string[];
  label_ids: string[];
  campaign_id: string | null;
}

/** The reasons the commit definer accepts for a row found invalid at commit; the same closed list is in the definer. */
export const ROW_REASONS: ReadonlySet<string> = new Set([
  "channels_required",
  "unknown_channel",
  "channel_not_connected",
  "duplicate_channel",
  "bad_date",
  "bad_time",
  "bad_zone",
  "invalid_zone",
  "bad_fold",
  "text_has_nul",
  "unknown_media",
  "media_unavailable",
  "mixed_media",
  "unknown_label",
  "too_many_labels",
  "unknown_campaign",
  "campaign_archived",
  "in_the_past",
  "local_time_nonexistent",
  "local_time_ambiguous",
  "text_too_long",
  "text_empty",
  "post_type_unsupported",
  "media_too_many",
  "media_too_large",
  "media_too_long",
  "provider_unavailable",
  "capability_missing",
  "not_importable",
  "text_or_media_required",
  "too_many_media_urls",
  "set_a_schedule_or_write_the_date",
  "no_eligible_approver",
  "settings_undeclared",
  "settings_type",
  "library_edit_required",
  "posts_edit_required",
  "address_not_allowed",
  "too_large",
  "unsupported_type",
  "heic_unsupported",
  "fetch_failed",
  "storage_full",
  "pending_uploads_full",
  "budget_exceeded",
  "fetch_timeout",
  "media_fetch_failed",
  "no_free_slot",
  "queue_choice_required",
  "fetching_off",
]);

export interface Checked {
  issues: Issue[];
  item: Omit<CommitItem, "row_no"> | null;
}

/** The cells a row was stored with: every column of the closed list as text, and the `setting.<key>` columns. */
export const rawCells = z
  .object(Object.fromEntries(COLUMNS.map((name) => [name, z.string()])))
  .catchall(z.string());

/** The reason a row that failed at commit keeps: the first issue's, or the general one when the list does not hold it. */
export const failureOf = (issues: readonly Issue[]): string => {
  const reason = issues[0]?.reason ?? "";
  return ROW_REASONS.has(reason) ? reason : "not_importable";
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const idsOf = (cell: string): string[] =>
  cell
    .split(";")
    .map((id) => id.trim().toLowerCase())
    .filter((id) => UUID.test(id));
const unique = (ids: string[]) => [...new Set(ids)];

type Defaults = Readonly<Record<string, string | number | boolean>>;

/** What a row is read against: the workspace's own facts and the settings each named channel's provider declares. */
interface Loaded extends RowContext {
  declared: ReadonlyMap<string, Defaults>;
}

const declaredBy = (providers: Providers, providerId: string): Defaults =>
  (Object.hasOwn(providers, providerId) ? providers[providerId]?.manifest.providerDefault : undefined) ?? {};

/** The channels, media, labels and campaigns of the workspace that the rows name, read once for all of them. */
async function loadContext(
  tx: TenantTx,
  workspaceId: string,
  rows: readonly Cells[],
  defaultZone: string,
  providers: Providers,
): Promise<Loaded> {
  const channelIds = unique(rows.flatMap((cells) => idsOf(cells.channels)));
  const mediaIds = unique(rows.flatMap((cells) => idsOf(cells.media_ids)));
  const channels = await tx.query<{ id: string; connection_state: string; provider_id: string }>(
    "SELECT id, connection_state, provider_id FROM app.channels WHERE workspace_id = $1 AND id = ANY ($2::uuid[])",
    [workspaceId, channelIds],
  );
  const labels = await tx.query<{ key: string; id: string }>(
    "SELECT lower(name) AS key, id FROM app.labels WHERE workspace_id = $1",
    [workspaceId],
  );
  const campaigns = await tx.query<{ key: string; id: string; archived: boolean }>(
    "SELECT lower(name) AS key, id, archived_at IS NOT NULL AS archived FROM app.campaigns WHERE workspace_id = $1",
    [workspaceId],
  );
  const media = mediaIds.length === 0 ? new Map() : await readyMediaOf(tx, workspaceId, mediaIds);
  return {
    defaultZone,
    declared: new Map(channels.rows.map((row) => [row.id, declaredBy(providers, row.provider_id)])),
    channels: new Map(
      channels.rows.map((row) => [row.id, { connected: row.connection_state === "connected" }]),
    ),
    labels: new Map(labels.rows.map((row) => [row.key, row.id])),
    campaigns: new Map(campaigns.rows.map((row) => [row.key, { id: row.id, archived: row.archived }])),
    media: new Map(
      [...media.values()].map((one) => [one.id, one.mime.startsWith("video/") ? "video" : "image"] as const),
    ),
  };
}

const COLUMN_OF: Readonly<Record<string, string>> = {
  local_time_nonexistent: "local_time",
  local_time_ambiguous: "local_time",
  invalid_zone: "time_zone",
  in_the_past: "local_time",
  media_unavailable: "media_ids",
  channel_not_connected: "channels",
  unknown_channel: "channels",
  provider_unavailable: "channels",
  set_a_schedule_or_write_the_date: "local_date",
};

interface ListedIssue {
  key: string;
  reason: string;
  channel_id?: string;
  limit?: number;
  allowed?: string[];
}

const tooManyOf = (channel_id: unknown, limit: unknown): Pick<Issue, "channel_id" | "limit"> => ({
  ...(typeof channel_id === "string" ? { channel_id } : {}),
  ...(typeof limit === "number" ? { limit } : {}),
});

const NAMED_SETTINGS: ReadonlySet<string> = new Set(["title", "first_comment"]);
const settingColumn = (key: string): string => (NAMED_SETTINGS.has(key) ? key : `setting.${key}`);

function variantIssueOf(first: ListedIssue): Issue {
  if (first.key === "media") {
    return {
      reason: `media_${first.reason}`,
      column: "media_ids",
      ...tooManyOf(first.channel_id, first.limit),
    };
  }
  return { reason: `${first.key.startsWith("parts") ? "parts" : first.key}_${first.reason}`, column: "text" };
}

// The server's own refusals carry fixed reason codes; one row names the first.
function issueOf(refusal: Refusal): Issue {
  const details = refusal.details ?? {};
  const reason = typeof details.reason === "string" ? details.reason : "not_importable";
  const first = Array.isArray(details.issues) ? (details.issues as ListedIssue[])[0] : undefined;
  if (first && reason === "variant_invalid") return variantIssueOf(first);
  if (first && reason.startsWith("settings_")) {
    return { reason, column: settingColumn(first.key), ...(first.allowed ? { allowed: first.allowed } : {}) };
  }
  if (reason === "media_unavailable" && details.rule === "too_many") {
    return { reason: "media_too_many", column: "media_ids", ...tooManyOf(details.channel_id, details.limit) };
  }
  const rule = typeof details.rule === "string" ? { rule: details.rule } : {};
  return { reason, column: COLUMN_OF[reason] ?? "text", ...rule };
}

export interface CheckDeps {
  providers: Providers;
  now: () => Date;
  workspaceZone: string;
  /** `skip` leaves the time unchecked and gives no variant times: a draft, or a row that has no slot yet. */
  time: "check" | "skip";
}

const present = (key: string, text: string): Record<string, string> => (text === "" ? {} : { [key]: text });

// The link stays as written at the end of the text; a title and a first comment are settings a network must declare.
function draftOf(value: RowValue, { media: kinds, declared }: Loaded): Draft {
  // An empty cell leaves the alt text out, so each file brings its own default.
  const media = value.mediaIds.map((id) => ({
    media_id: id,
    ...present("alt_text", value.altText),
    crop: null,
  }));
  const post_type = typeFor(media, (id) => kinds.get(id) ?? "image");
  const text = [value.text, value.link].filter((part) => part !== "").join("\n");
  const settings = {
    ...value.settings,
    ...present("title", value.title),
    ...present("first_comment", value.firstComment),
  };
  return {
    variants: value.channelIds.map((channel_id) => ({
      channel_id,
      locale: null,
      post_type,
      text,
      parts: [],
      settings: typeSettings(settings, declared.get(channel_id) ?? {}),
      media,
    })),
  };
}

async function serverChecks(
  tx: TenantTx,
  workspaceId: string,
  value: RowValue,
  context: Loaded,
  deps: CheckDeps,
): Promise<Pick<CommitItem, "snapshot" | "snapshot_hash" | "variants">> {
  const draft = draftOf(value, context);
  const { snapshot, hash } = await resolveDraft(tx, workspaceId, draft, deps.providers, deps.now());
  // The stored draft, so a file's default is held to the channel's limits too.
  await checkVariants(tx, workspaceId, snapshot.draft, deps.providers);
  if (deps.time === "skip") return { snapshot, snapshot_hash: hash.toString("hex"), variants: [] };
  if (value.localDue === null) {
    throw new Refusal("unprocessable_content", "the row has no time", {
      details: { reason: "set_a_schedule_or_write_the_date" },
    });
  }
  const due = await workspaceDue(
    tx,
    workspaceId,
    value.localDue,
    value.fold ?? undefined,
    value.zone,
    deps.workspaceZone,
  );
  if (Date.parse(due.due_at) <= deps.now().getTime()) {
    throw new Refusal("unprocessable_content", "the time is in the past", {
      details: { reason: "in_the_past" },
    });
  }
  return {
    snapshot,
    snapshot_hash: hash.toString("hex"),
    variants: value.channelIds.map((channel_id) => ({
      channel_id,
      due_at: due.due_at,
      local_due: due.local_due,
      due_tz: due.due_tz,
      fold: due.chosen,
    })),
  };
}

const shapeIssue = ({ reason, column, form }: RowIssue): Issue => ({
  reason,
  column,
  ...(form === undefined ? {} : { form }),
});

/** One row against the workspace, then against the channels' rules and the clock; any refusal other than a row's own propagates. */
async function checkRow(
  tx: TenantTx,
  workspaceId: string,
  cells: Cells,
  context: Loaded,
  deps: CheckDeps,
): Promise<Checked> {
  const shape = validateRow(cells, context);
  if (!shape.ok) return { issues: shape.reasons.map(shapeIssue), item: null };
  try {
    const checked = await serverChecks(tx, workspaceId, shape.value, context, deps);
    return {
      issues: [],
      item: {
        ...checked,
        media_ids: shape.value.mediaIds,
        label_ids: shape.value.labelIds,
        campaign_id: shape.value.campaignId,
      },
    };
  } catch (error) {
    if (error instanceof Refusal) return { issues: [issueOf(error)], item: null };
    throw error;
  }
}

/** Rows read against what the workspace holds once for all of them; `times` says per row whether its time is judged. */
export async function checkCells(
  tx: TenantTx,
  workspaceId: string,
  cells: readonly Cells[],
  times: readonly CheckDeps["time"][],
  deps: Omit<CheckDeps, "time">,
): Promise<Checked[]> {
  const context = await loadContext(tx, workspaceId, cells, deps.workspaceZone, deps.providers);
  const checked: Checked[] = [];
  for (const [at, one] of cells.entries()) {
    checked.push(await checkRow(tx, workspaceId, one, context, { ...deps, time: times[at] ?? "check" }));
  }
  return checked;
}
