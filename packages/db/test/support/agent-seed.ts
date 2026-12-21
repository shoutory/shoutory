import type { Client } from "pg";
import { plantKey } from "./key-seed.js";

// Plants an agent the way a definer test needs it, by plain SQL as the superuser: a key, and the one policy row of
// that key in one workspace. A policy of `null` plants a key with no row at all.
export interface PolicyShape {
  mode?: "supervised" | "bounded";
  cap?: number;
  kinds?: string[];
}

export async function plantAgentPolicy(
  admin: Client,
  ws: string,
  key: string,
  o: PolicyShape = {},
): Promise<string> {
  return (
    await admin.query(
      `INSERT INTO app.agent_policies (workspace_id, api_key_id, mode, daily_post_cap, allowed_kinds)
       VALUES ($1, $2, $3, $4, $5::text[]) RETURNING id`,
      [
        ws,
        key,
        o.mode ?? "bounded",
        o.cap ?? 3,
        o.kinds ?? ["create_draft", "schedule", "publish_now", "delete"],
      ],
    )
  ).rows[0].id as string;
}

export interface PlantAgent {
  ws: string;
  createdBy: string;
  scopes?: string[];
  policy?: PolicyShape | null;
}

export async function plantAgent(
  admin: Client,
  o: PlantAgent,
): Promise<{ key: string; policy: string | null }> {
  const key = await plantKey(admin, {
    createdBy: o.createdBy,
    workspaces: [o.ws],
    noPolicy: true,
    ...(o.scopes ? { scopes: o.scopes } : {}),
  });
  const policy = o.policy === null ? null : await plantAgentPolicy(admin, o.ws, key, o.policy);
  return { key, policy };
}

export async function plantCounter(
  admin: Client,
  ws: string,
  policy: string,
  day: string,
  used: number,
): Promise<void> {
  await admin.query(
    "INSERT INTO app.agent_budget_counters (workspace_id, policy_id, day, posts_used) VALUES ($1, $2, $3, $4)",
    [ws, policy, day, used],
  );
}

export const usedOn = async (admin: Client, policy: string, day: string): Promise<number> =>
  ((
    await admin.query(
      "SELECT coalesce(sum(posts_used), 0)::int AS n FROM app.agent_budget_counters WHERE policy_id = $1 AND day = $2",
      [policy, day],
    )
  ).rows[0]?.n as number) ?? 0;
