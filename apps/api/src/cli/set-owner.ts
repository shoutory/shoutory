import { createAppPool } from "@shoutory/db/pool";
import { z } from "zod";
import type { CliIo } from "./main.js";

export type OwnedKind = "workspace" | "organization";

const DEFINERS: Readonly<Record<OwnedKind, string>> = {
  workspace: "SELECT app.workspace_owner_set($1, $2) AS outcome",
  organization: "SELECT app.organization_owner_set($1, $2) AS outcome",
};

const refusals = (kind: OwnedKind): Readonly<Record<string, string>> => ({
  unknown: `no ${kind} has this id`,
  has_owner: `the ${kind} has an Owner`,
  not_member: `no active member of this ${kind} has this address`,
});

/**
 * `shoutory workspace|organization set-owner <id> --email <address>`: names a member as the Owner of one that has none,
 * as a restore can leave it. It runs as the owner role of the database, which no running app holds.
 */
export async function setOwnerCommand(
  env: NodeJS.ProcessEnv,
  io: CliIo,
  kind: OwnedKind,
  target: { readonly id: string; readonly address: string },
): Promise<number> {
  const id = z.uuid().parse(target.id);
  const email = z.email().max(320).parse(target.address);
  const url = env.SHOUTORY_DATABASE_URL_OWNER;
  if (!url) throw new Error("SHOUTORY_DATABASE_URL_OWNER is not set; naming an Owner runs as the owner role");
  const pool = createAppPool(url, () => io.stderr("database pool error"));
  try {
    const found = await pool.query<{ outcome: string }>(DEFINERS[kind], [id, email]);
    const outcome = found.rows[0]?.outcome ?? "";
    if (outcome !== "ok") {
      io.stderr(refusals(kind)[outcome] ?? "no Owner was named");
      return 1;
    }
    io.stdout(`the ${kind} ${id} has a new Owner`);
    return 0;
  } finally {
    await pool.end();
  }
}
