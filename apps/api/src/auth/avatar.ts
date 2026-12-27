import type { TenantTx } from "@shoutory/db/context";

export async function avatarAtOf(tx: TenantTx, userId: string): Promise<Date | null> {
  const found = await tx.query<{ avatar_at: Date | null }>(
    "SELECT avatar_at FROM app.user_profiles WHERE user_id = $1",
    [userId],
  );
  return found.rows[0]?.avatar_at ?? null;
}
