import { type Draft, targetOf } from "@shoutory/core/content";
import type { TenantTx } from "@shoutory/db/context";
import { z } from "zod";

const storedDraft = z.object({
  variants: z.array(
    z.object({
      channel_id: z.string(),
      locale: z.string().nullable(),
      media: z.array(z.object({ media_id: z.string(), alt_text: z.string().nullable() })),
    }),
  ),
});

const useOf = (variant: { channel_id: string; locale: string | null }, mediaId: string) =>
  `${targetOf({ ...variant, channel_id: variant.channel_id.toLowerCase() })}/${mediaId.toLowerCase()}`;

/** The text of each file on each variant of the post's current version. */
async function storedUses(tx: TenantTx, workspaceId: string, postId: string) {
  const found = await tx.query<{ draft: unknown }>(
    `SELECT v.snapshot -> 'draft' AS draft FROM app.posts AS p
       JOIN app.post_versions AS v ON v.workspace_id = p.workspace_id AND v.id = p.current_version_id
     WHERE p.workspace_id = $1 AND p.id = $2`,
    [workspaceId, postId],
  );
  const read = storedDraft.safeParse(found.rows[0]?.draft);
  const variants = read.success ? read.data.variants : [];
  return new Map(
    variants.flatMap((variant) =>
      variant.media.map((medium) => [useOf(variant, medium.media_id), medium.alt_text] as const),
    ),
  );
}

async function defaultsOf(tx: TenantTx, workspaceId: string, ids: readonly string[]) {
  const found = await tx.query<{ id: string; alt_text: string | null }>(
    "SELECT id, alt_text FROM app.media_assets WHERE workspace_id = $1 AND id = ANY ($2::uuid[])",
    [workspaceId, ids],
  );
  return new Map(found.rows.map((row) => [row.id, row.alt_text]));
}

/**
 * The draft with every left-out alt text written in: a file already on that variant of `postId` keeps what it has, and
 * a file new to it copies the file's default. A null that was given stays.
 */
export async function withAltText(
  tx: TenantTx,
  workspaceId: string,
  draft: Draft,
  postId?: string,
): Promise<Draft> {
  const leftOut = draft.variants.flatMap((variant) =>
    variant.media.filter((medium) => medium.alt_text === undefined),
  );
  if (leftOut.length === 0) return draft;
  const stored = postId === undefined ? undefined : await storedUses(tx, workspaceId, postId);
  const defaults = await defaultsOf(tx, workspaceId, [...new Set(leftOut.map((medium) => medium.media_id))]);
  return {
    ...draft,
    variants: draft.variants.map((variant) => ({
      ...variant,
      media: variant.media.map((medium) => {
        if (medium.alt_text !== undefined) return medium;
        const use = useOf(variant, medium.media_id);
        const text = stored?.has(use) ? stored.get(use) : defaults.get(medium.media_id.toLowerCase());
        return { ...medium, alt_text: text ?? null };
      }),
    })),
  };
}
