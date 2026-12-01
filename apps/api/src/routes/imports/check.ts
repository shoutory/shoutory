import { type Draft, typeFor } from "@shoutory/core/content";
import type { Cells } from "@shoutory/core/import/csv";
import { type RowContext, type RowIssue, type RowValue, validateRow } from "@shoutory/core/import/row";
import type { TenantTx } from "@shoutory/db/context";
import { Refusal } from "../../errors/refusal.js";
import { workspaceDue } from "../operations/operations.js";
import { checkVariants, type Providers, readyMediaOf, resolveDraft } from "../posts/resolve.js";

// What is wrong with one row: a reason code, the column it is about, and the form a date or time must have.
export interface Issue {
  reason: string;
  column: string;
  form?: string;
  rule?: string;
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
  "provider_unavailable",
  "capability_missing",
  "not_importable",
]);

export interface Checked {
  issues: Issue[];
  item: Omit<CommitItem, "row_no"> | null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const idsOf = (cell: string): string[] =>
  cell
    .split(";")
    .map((id) => id.trim().toLowerCase())
    .filter((id) => UUID.test(id));
const unique = (ids: string[]) => [...new Set(ids)];

/** The channels, media, labels and campaigns of the workspace that the rows name, read once for all of them. */
export async function loadContext(
  tx: TenantTx,
  workspaceId: string,
  rows: readonly Cells[],
  defaultZone: string,
): Promise<RowContext> {
  const channelIds = unique(rows.flatMap((cells) => idsOf(cells.channels)));
  const mediaIds = unique(rows.flatMap((cells) => idsOf(cells.media_ids)));
  const channels = await tx.query<{ id: string; connection_state: string }>(
    "SELECT id, connection_state FROM app.channels WHERE workspace_id = $1 AND id = ANY ($2::uuid[])",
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
};

interface ListedIssue {
  key: string;
  reason: string;
}

// The server's own refusals carry fixed reason codes; one row names the first.
function issueOf(refusal: Refusal): Issue {
  const details = refusal.details ?? {};
  const reason = typeof details.reason === "string" ? details.reason : "not_importable";
  if (reason === "variant_invalid" && Array.isArray(details.issues)) {
    const first = (details.issues as ListedIssue[])[0];
    if (first) {
      const key = first.key.startsWith("parts") ? "parts" : first.key;
      return { reason: `${key}_${first.reason}`, column: key === "media" ? "media_ids" : "text" };
    }
  }
  const rule = typeof details.rule === "string" ? { rule: details.rule } : {};
  return { reason, column: COLUMN_OF[reason] ?? "text", ...rule };
}

export interface CheckDeps {
  providers: Providers;
  now: () => Date;
  workspaceZone: string;
}

function draftOf(value: RowValue, kinds: RowContext["media"]): Draft {
  const media = value.mediaIds.map((id) => ({ media_id: id, alt_text: null, crop: null }));
  const post_type = typeFor(media, (id) => kinds.get(id) ?? "image");
  return {
    variants: value.channelIds.map((channel_id) => ({
      channel_id,
      locale: null,
      post_type,
      text: value.text,
      parts: [],
      settings: {},
      media,
    })),
  };
}

async function serverChecks(
  tx: TenantTx,
  workspaceId: string,
  value: RowValue,
  context: RowContext,
  deps: CheckDeps,
): Promise<Pick<CommitItem, "snapshot" | "snapshot_hash" | "variants">> {
  const draft = draftOf(value, context.media);
  const { snapshot, hash } = await resolveDraft(tx, workspaceId, draft, deps.providers, deps.now());
  await checkVariants(tx, workspaceId, draft, deps.providers);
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
export async function checkRow(
  tx: TenantTx,
  workspaceId: string,
  cells: Cells,
  context: RowContext,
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
