import type { LoadedRing } from "../keys/loader.js";
import { collectSecrets, createScrubber } from "../logging/scrub.js";
import type { Composition } from "../main.js";
import { auditVerifyCommand } from "./audit-verify.js";
import { mailCheckCommand } from "./mail-check.js";
import { migrateCommand } from "./migrate.js";
import { restoreCommand } from "./restore.js";
import { checkCommand } from "./secrets/check.js";
import { resealCommand } from "./secrets/reseal.js";
import { storageCheckCommand } from "./storage-check.js";

export interface CliIo {
  readonly stdout: (line: string) => void;
  readonly stderr: (line: string) => void;
}

const USAGE =
  "usage: shoutory <command>; commands: migrate, restore, mail check, storage check, secrets check, secrets reseal, audit verify [YYYY-MM-DD]";

type Command = (
  env: NodeJS.ProcessEnv,
  io: CliIo,
  composition: Composition | undefined,
  loaded: LoadedRing,
) => Promise<number>;

// A command is the whole argument list, so an extra or a missing word is a usage error.
const COMMANDS: ReadonlyMap<string, Command> = new Map([
  [
    "migrate",
    async (env, io) => {
      await migrateCommand(env, io.stdout);
      return 0;
    },
  ],
  ["mail check", (env, io) => mailCheckCommand(env, io)],
  ["storage check", storageCheckCommand],
  ["secrets check", checkCommand],
  ["secrets reseal", resealCommand],
  ["restore", restoreCommand],
]);

export async function run(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
  io: CliIo,
  composition?: Composition,
): Promise<number> {
  // `audit verify` is the one command with an argument of its own (a day); it checks that argument itself.
  const withDay = argv[0] === "audit" && argv[1] === "verify";
  const command = withDay
    ? (e: NodeJS.ProcessEnv, i: CliIo) => auditVerifyCommand(e, i, argv.slice(2))
    : COMMANDS.get(argv.join(" "));
  if (!command) {
    io.stderr(USAGE);
    return 2;
  }
  const loaded: LoadedRing = {};
  try {
    return await command(env, io, composition, loaded);
  } catch (error) {
    const message = error instanceof Error ? error.message : "the command failed";
    io.stderr(String(createScrubber(collectSecrets(env, loaded.keys))(message)));
    return 1;
  }
}
