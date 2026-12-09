import { withHeldClient } from "@shoutory/db/locks";
import type { AppPool } from "@shoutory/db/pool";
import { Refusal } from "../errors/refusal.js";
import { SOCIAL_PROVIDERS, type SocialId } from "./social-credentials.js";

const isSocial = (provider: string): provider is SocialId =>
  (SOCIAL_PROVIDERS as readonly string[]).includes(provider);

// A person has a handful of ways to sign in at most.
const ACCOUNT_LIMIT = 50;

interface LinkedAccount {
  readonly id: string;
  readonly provider: SocialId;
  readonly linked_at: Date;
}

interface UnlinkInput {
  readonly userId: string;
  readonly accountId: string;
  readonly requestId: string;
  readonly ipHmac: Buffer;
}

export interface SocialAccounts {
  /** The provider identities of one user and whether one may be removed while another way to sign in remains. */
  list(userId: string): Promise<{ accounts: LinkedAccount[]; can_unlink: boolean }>;
  /** Removes one provider identity and writes its audit row in the same transaction. */
  unlink(input: UnlinkInput): Promise<void>;
}

interface AccountRow {
  readonly id: string;
  readonly provider_id: string;
  readonly created_at: Date;
}

const rowsOf = async (client: Pick<AppPool, "query">, userId: string): Promise<AccountRow[]> =>
  (
    await client.query(
      "SELECT id, provider_id, created_at FROM auth.account WHERE user_id = $1 ORDER BY created_at, id LIMIT $2",
      [userId, ACCOUNT_LIMIT],
    )
  ).rows as AccountRow[];

// The caller rethrows the failure that led here; a failed rollback must not replace it.
export async function rolledBack(client: { query(text: string): Promise<unknown> }): Promise<boolean> {
  try {
    await client.query("ROLLBACK");
    return true;
  } catch {
    return false;
  }
}

export function createSocialAccounts(pool: AppPool): SocialAccounts {
  return {
    async list(userId) {
      const rows = await rowsOf(pool, userId);
      const accounts = rows.flatMap((row) =>
        isSocial(row.provider_id)
          ? [{ id: row.id, provider: row.provider_id, linked_at: row.created_at }]
          : [],
      );
      // The password row counts as a way to sign in; the sign-in link by mail does not.
      return { accounts, can_unlink: rows.length >= 2 };
    },
    unlink({ userId, accountId, requestId, ipHmac }) {
      return withHeldClient(pool, async (client, doom) => {
        try {
          await client.query("BEGIN");
          // Two unlinks at once take turns here, so the second counts what the first left.
          await client.query('SELECT 1 FROM auth."user" WHERE id = $1 FOR UPDATE', [userId]);
          const rows = await rowsOf(client, userId);
          const target = rows.find((row) => row.id === accountId);
          if (!target || !isSocial(target.provider_id)) {
            throw new Refusal("validation_failed", "the account cannot be unlinked", {
              details: { reason: "not_unlinkable" },
            });
          }
          if (rows.length < 2) {
            throw new Refusal("conflict", "the last way to sign in cannot be removed", {
              details: { reason: "last_method" },
            });
          }
          await client.query("DELETE FROM auth.account WHERE id = $1 AND user_id = $2", [accountId, userId]);
          await client.query("SELECT app.audit_insert_instance($1, 'user', $2, $3, $4, $5)", [
            "auth.social_unlink",
            userId,
            requestId,
            ipHmac,
            JSON.stringify({ method: "social", provider: target.provider_id }),
          ]);
          await client.query("COMMIT");
        } catch (error) {
          // A client whose rollback failed holds an open transaction, so it is destroyed, not handed to the next caller.
          if (!(await rolledBack(client))) doom();
          throw error;
        }
      });
    },
  };
}
