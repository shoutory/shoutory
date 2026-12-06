import {
  HEAD_OBJECT_FOLDER,
  INSTANCE_CHAIN,
  isUtcDay,
  parseAuditKeys,
  parseHeadObjectKey,
} from "@shoutory/core/audit/signing";
import { parseStorageEnv } from "@shoutory/core/config";
import { listedPages, type StorageDriver } from "@shoutory/core/storage";
import { createAppPool } from "@shoutory/db/pool";
import { type DayFacts, judgeDays } from "../audit/verify.js";
import { createStorageDriver } from "../storage/driver.js";
import type { CliIo } from "./main.js";

const USAGE = "usage: shoutory audit verify [YYYY-MM-DD]";
// A day with no signature yet, or one that is still open, is not a failure.
const FINE = new Set(["verified", "open", "empty"]);

interface Broken {
  readonly id: string;
  readonly workspace_id: string | null;
}

interface Chain extends Omit<DayFacts, "day" | "head_hex"> {
  readonly workspace_id: string | null;
  readonly head_hash: Buffer | null;
}

type Pool = ReturnType<typeof createAppPool>;

// The chains the head objects of the day name: a chain whose rows and head are both gone is still named there.
async function chainsOfObjects(storage: StorageDriver, day: string): Promise<(string | null)[]> {
  const found: (string | null)[] = [];
  for await (const keys of listedPages(storage, `${HEAD_OBJECT_FOLDER}${day}/`)) {
    for (const key of keys) {
      const chain = parseHeadObjectKey(key)?.chain;
      if (chain !== undefined) found.push(chain === INSTANCE_CHAIN ? null : chain);
    }
  }
  return found;
}

const goneChain = (workspaceId: string | null): Chain => ({
  workspace_id: workspaceId,
  head_hash: null,
  has_head: false,
  signature: null,
  key_id: null,
  has_rows: false,
  first_broken: null,
});

interface HeadReport {
  readonly problems: string[];
  readonly unsigned: string[];
}

// The signature and the copy outside the database of every chain of the day, against the public keys of the instance.
// The objects are read whatever the signatures say, so a head whose signature was removed is still caught.
async function checkHeads(pool: Pool, env: NodeJS.ProcessEnv, day: string): Promise<HeadReport> {
  const keys = parseAuditKeys(env);
  const found = await pool.query<Chain>("SELECT * FROM app.audit_day_chains($1::date)", [day]);
  const storage = createStorageDriver(parseStorageEnv(env));
  try {
    const known = new Set(found.rows.map((chain) => chain.workspace_id));
    const gone = (await chainsOfObjects(storage, day)).filter((id) => !known.has(id)).map(goneChain);
    const report: HeadReport = { problems: [], unsigned: [] };
    for (const chain of [...found.rows, ...gone]) {
      const facts: DayFacts = { ...chain, day, head_hex: chain.head_hash?.toString("hex") ?? null };
      const name = chain.workspace_id ?? INSTANCE_CHAIN;
      const [answer] = await judgeDays({ workspaceId: name, storage, keys, now: new Date() }, [facts]);
      if (answer?.state === "unsigned") report.unsigned.push(name);
      else if (answer && !FINE.has(answer.state))
        report.problems.push(`audit head of ${name} on ${day}: ${answer.state}`);
    }
    return report;
  } finally {
    storage.close?.();
  }
}

/**
 * `shoutory audit verify [day]`: the database recomputes the hash chain of one UTC day (today by default), then each
 * chain's head is checked against its signature and the copy kept outside the database. It exits 0 when everything
 * holds, 1 naming the first broken row or each head that does not check, 2 for a bad argument. Image-side: it runs as
 * the owner role, the one role the verifier definers answer.
 */
export async function auditVerifyCommand(
  env: NodeJS.ProcessEnv,
  io: CliIo,
  args: readonly string[],
): Promise<number> {
  const day = args[0] ?? new Date().toISOString().slice(0, 10);
  if (args.length > 1 || !isUtcDay(day)) {
    io.stderr(USAGE);
    return 2;
  }
  const url = env.SHOUTORY_DATABASE_URL_OWNER;
  if (!url) throw new Error("SHOUTORY_DATABASE_URL_OWNER is not set; the chain check runs as the owner role");
  const pool = createAppPool(url, () => io.stderr("database pool error"));
  try {
    const found = await pool.query<Broken>("SELECT id, workspace_id FROM app.audit_chain_check($1::date)", [
      day,
    ]);
    const broken = found.rows[0];
    if (broken) {
      const chain = broken.workspace_id === null ? "instance chain" : `workspace ${broken.workspace_id}`;
      io.stderr(`audit chain broken on ${day} at row ${broken.id} (${chain})`);
      return 1;
    }
    const { problems, unsigned } = await checkHeads(pool, env, day);
    for (const problem of problems) io.stderr(problem);
    if (problems.length > 0) return 1;
    io.stdout(
      unsigned.length === 0
        ? `audit chain verified for ${day}`
        : `audit chain intact for ${day}; unsigned heads: ${unsigned.join(", ")}`,
    );
    return 0;
  } finally {
    await pool.end();
  }
}
