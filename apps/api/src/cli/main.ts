import type { LoadedRing } from "../keys/loader.js";
import { collectSecrets, createScrubber } from "../logging/scrub.js";
import type { Composition } from "../main.js";
import { adminLinkCommand } from "./admin-link.js";
import { auditVerifyCommand } from "./audit-verify.js";
import { initCommand } from "./init.js";
import { mailCheckCommand } from "./mail-check.js";
import { migrateCommand } from "./migrate.js";
import { restoreCommand } from "./restore.js";
import { secondFactorOffCommand } from "./second-factor-off.js";
import { checkCommand } from "./secrets/check.js";
import { resealCommand } from "./secrets/reseal.js";
import { type OwnedKind, setOwnerCommand } from "./set-owner.js";
import { storageCheckCommand } from "./storage-check.js";

export interface CliIo {
  readonly stdout: (line: string) => void;
  readonly stderr: (line: string) => void;
}

const USAGE =
  "usage: shoutory <command>; commands: init <origin>, admin link [--email <address>], account second-factor off --email <address>, migrate, restore, mail check, storage check, secrets check, secrets reseal, audit verify [YYYY-MM-DD], workspace|organization set-owner <id> --email <address>";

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

function adminLink(args: readonly string[]): Command | undefined {
  if (args.length === 0) return (env, io) => adminLinkCommand(env, io, undefined);
  const [flag, address] = args;
  return args.length === 2 && flag === "--email"
    ? (env, io) => adminLinkCommand(env, io, address)
    : undefined;
}

function setOwner(kind: OwnedKind, args: readonly string[]): Command | undefined {
  const [id = "", flag = "", address = ""] = args;
  return args.length === 3 && flag === "--email"
    ? (env, io) => setOwnerCommand(env, io, kind, { id, address })
    : undefined;
}

function secondFactorOff(args: readonly string[]): Command | undefined {
  const [action = "", flag = "", address = ""] = args;
  return args.length === 3 && action === "off" && flag === "--email"
    ? (env, io, composition, loaded) => secondFactorOffCommand(env, io, address, composition, loaded)
    : undefined;
}

// The commands with an argument of their own; each checks it itself. `init` writes under the folder it runs in.
function withArgument(argv: readonly string[]): Command | undefined {
  const [first = "", second = ""] = argv;
  if (first === "account" && second === "second-factor") return secondFactorOff(argv.slice(2));
  if (first === "audit" && second === "verify")
    return (env, io) => auditVerifyCommand(env, io, argv.slice(2));
  if (first === "init" && argv.length === 2) return (_env, io) => initCommand(second, process.cwd(), io);
  if (first === "admin" && second === "link") return adminLink(argv.slice(2));
  if ((first === "workspace" || first === "organization") && second === "set-owner")
    return setOwner(first, argv.slice(2));
  return undefined;
}

export async function run(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
  io: CliIo,
  composition?: Composition,
): Promise<number> {
  const command = withArgument(argv) ?? COMMANDS.get(argv.join(" "));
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
