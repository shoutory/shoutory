import { randomBytes, randomUUID } from "node:crypto";
import { databaseUrlOf, parseEnv } from "@shoutory/core/config";
import { createAppPool } from "@shoutory/db/pool";
import { z } from "zod";
import { adminLinkDigest } from "../auth/admin-link.js";
import { foldedAddress } from "../auth/sso/domains.js";
import type { CliIo } from "./main.js";

const TOKEN_BYTES = 32;
const REFUSALS: Readonly<Record<string, string>> = {
  unknown: "no account has this address",
  suspended: "the account with this address is suspended",
  sso: "this address signs in with the company account, so it has no password to set",
};

/**
 * `shoutory admin link [--email <address>]`: prints the one link that makes an instance admin, or with an address the
 * link that sets that account's password and makes it an admin. It needs no more than the server's console.
 */
export async function adminLinkCommand(
  env: NodeJS.ProcessEnv,
  io: CliIo,
  address: string | undefined,
): Promise<number> {
  const email = address === undefined ? null : z.email().max(320).parse(address).toLowerCase();
  const config = parseEnv(env);
  if (!config.publicOrigin) throw new Error("SHOUTORY_PUBLIC_ORIGIN is not set; the link needs it");
  // The first letter only tells the page which form to show; the server decides by what it stored.
  const token = `${email === null ? "a" : "r"}.${randomBytes(TOKEN_BYTES).toString("base64url")}`;
  const pool = createAppPool(databaseUrlOf(config, "auth").expose(), () => io.stderr("database pool error"));
  try {
    const made = await pool.query<{ answer: string }>(
      "SELECT app.admin_link_create($1, $2, $3, $4) AS answer",
      [
        adminLinkDigest(config.hmacPepper, token),
        email,
        email === null ? null : (foldedAddress(email) ?? email),
        randomUUID(),
      ],
    );
    const answer = made.rows[0]?.answer ?? "";
    if (answer !== "ok") {
      io.stderr(REFUSALS[answer] ?? "the link could not be made");
      return 1;
    }
    io.stdout(`${config.publicOrigin}/auth/admin#${token}`);
    io.stdout("Open it within 1 hour. It works once, and a newer link replaces it.");
    return 0;
  } finally {
    await pool.end();
  }
}
