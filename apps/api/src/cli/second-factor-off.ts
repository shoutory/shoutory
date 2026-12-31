import { randomUUID } from "node:crypto";
import { databaseUrlOf, parseEnv } from "@shoutory/core/config";
import { type AppPool, createAppPool } from "@shoutory/db/pool";
import { z } from "zod";
import type { LoadedRing } from "../keys/loader.js";
import { mailLanguage } from "../mail/chosen-language.js";
import { enqueueMail, type MailDeps } from "../mail/enqueue.js";
import type { Composition } from "../main.js";
import type { CliIo } from "./main.js";
import { openCustody } from "./secrets/check.js";

const REFUSALS: Readonly<Record<string, string>> = {
  unknown: "no account has this address",
  none: "the account with this address has no two-step verification to turn off",
};

// The change and the mail that tells of it are one transaction: neither stands without the other.
async function endAndTell(pool: AppPool, email: string, mail: MailDeps): Promise<string> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const ended = await client.query<{ answer: string }>("SELECT app.second_factor_end($1, $2) AS answer", [
      email,
      randomUUID(),
    ]);
    const answer = ended.rows[0]?.answer ?? "";
    if (answer === "ok") {
      const locale = await mailLanguage(client, email, undefined);
      await enqueueMail(
        client,
        { workspaceId: null, recipient: email, template: "second_factor_ended", locale, vars: {} },
        mail,
      );
    }
    await client.query("COMMIT");
    client.release();
    return answer;
  } catch (error) {
    // Ending the connection rolls back whatever it had open.
    client.release(true);
    throw error;
  }
}

/**
 * `shoutory account second-factor off --email <address>`: turns off one person's two-step verification, ends every
 * session of theirs and mails them. It needs no more than the server's console.
 */
export async function secondFactorOffCommand(
  env: NodeJS.ProcessEnv,
  io: CliIo,
  address: string,
  composition: Composition | undefined,
  loaded: LoadedRing,
): Promise<number> {
  const email = z.email().max(320).parse(address).toLowerCase();
  const config = parseEnv(env);
  const custody = await openCustody(env, io, composition, loaded);
  const pool = createAppPool(databaseUrlOf(config, "auth").expose(), () => io.stderr("database pool error"));
  try {
    const answer = await endAndTell(pool, email, { keys: custody.keys, pepper: config.hmacPepper });
    if (answer !== "ok") {
      io.stderr(REFUSALS[answer] ?? "two-step verification could not be turned off");
      return 1;
    }
    io.stdout("Two-step verification is off and every session has ended. The person was sent a mail.");
    return 0;
  } finally {
    try {
      await pool.end();
    } finally {
      await custody.close();
    }
  }
}
