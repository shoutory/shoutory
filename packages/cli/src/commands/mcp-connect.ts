import { stat } from "node:fs/promises";
import { readCredential } from "../auth/store.js";
import { type Answer, type Command, type Context, type Input, textFlag } from "../command.js";
import { CliError, EXIT, type ExitCode } from "../errors.js";
import { parseServerUrl } from "../http.js";
import { ALIASES, CLIENTS, type Client } from "../mcp/clients.js";
import { type Change, ENTRY, editJson } from "../mcp/entry.js";
import { editToml, tomlBlock } from "../mcp/toml-entry.js";
import { readConfig, writeConfig } from "../mcp/write-config.js";

const DESKTOP = "claude-desktop";
const written = Object.keys(CLIENTS);
// The desktop app is told its steps and has no file of its own, so it is named beside the ones that do.
const NAMES = written.toSpliced(written.indexOf("gemini") + 1, 0, DESKTOP).join(", ");

async function addressOf(input: Input, context: Context): Promise<string> {
  const server = textFlag(input, "server") ?? (await readCredential(context))?.server;
  if (server === undefined) throw new CliError(EXIT.usage, "sign in first, or name the server with --server");
  return `${parseServerUrl(server).origin}/mcp`;
}

// Its file holds local servers only, and a bridge through npx is not something to install for a person.
function desktopSteps(url: string): Answer {
  const lines = [
    "Claude Desktop adds a remote server inside the app:",
    "1. Open Settings, then Connectors.",
    "2. Add a custom connector with this address:",
    `   ${url}`,
  ];
  return { json: { client: DESKTOP, url }, lines };
}

/** For a client whose file was moved by its own variables. */
function movedSteps(name: string, variables: readonly string[], change: Change, url: string): Answer {
  const set = variables.join(", ");
  const step =
    change.entry === undefined
      ? `1. In ${name}, remove the ${ENTRY} server.`
      : `1. In ${name}, add a remote server named ${ENTRY}, type ${change.entry.type}, with this address:`;
  const lines = [`${set} moves the settings of ${name}, so change them in the app:`, step];
  if (change.entry !== undefined) lines.push(`   ${url}`);
  return { json: { client: name, ...(url === "" ? {} : { url }) }, lines };
}

/** Our own entry as it would be written, and nothing else of the file. */
function preview(client: Client, file: string, change: Change): Answer {
  const { entry } = change;
  const json = { file, entry: entry ?? null, dryRun: true };
  if (entry === undefined) return { json, lines: [`Would remove the ${ENTRY} entry from ${file}.`] };
  const block =
    client.format === "toml"
      ? tomlBlock(entry)
      : JSON.stringify({ [client.root]: { [ENTRY]: entry } }, null, 2).split("\n");
  return { json, lines: [`Would write to ${file}:`, ...block] };
}

/** The new text of the file; a refusal names the file, since a person may have several. */
function edited(client: Client, file: string, text: string | undefined, change: Change): string | undefined {
  try {
    return client.format === "toml" ? editToml(text, change) : editJson(text, change, client.root);
  } catch (error) {
    if (!(error instanceof CliError)) throw error;
    throw new CliError(error.exit, `${file}: ${error.message}`, error.details);
  }
}

async function apply(context: Context, client: Client, change: Change, dryRun: boolean): Promise<Answer> {
  const file = client.file(context);
  const config = await readConfig(file);
  const next = edited(client, file, config.text, change);
  if (next === undefined) return { json: { file, changed: false }, lines: [`Nothing to change in ${file}.`] };
  if (dryRun) return preview(client, file, change);
  const backup = await writeConfig(context, config, next);
  const done = change.entry === undefined ? "Removed" : "Wrote";
  const kept = backup === undefined ? [] : [`The file as it was is in ${backup}`];
  return {
    json: { file, changed: true, backup: backup ?? null },
    lines: [`${done} the ${ENTRY} entry in ${file}.`, ...kept],
  };
}

const movedBy = (client: Client, context: Context) =>
  (client.moved ?? []).filter((variable) => context.env[variable]);

/** What is asked of every client; the address is empty when the entry is being removed. */
interface Asked {
  readonly url: string;
  readonly remove: boolean;
  readonly force: boolean;
  readonly dryRun: boolean;
}

async function askedOf(input: Input, context: Context): Promise<Asked> {
  const remove = input.flags.remove === true;
  const url = remove ? "" : await addressOf(input, context);
  return { url, remove, force: input.flags.force === true, dryRun: input.flags["dry-run"] === true };
}

function connectOne(context: Context, name: string, client: Client, asked: Asked): Promise<Answer> {
  const change = { entry: asked.remove ? undefined : client.entry(asked.url), force: asked.force };
  const moved = movedBy(client, context);
  if (moved.length > 0) return Promise.resolve(movedSteps(name, moved, change, asked.url));
  return apply(context, client, change, asked.dryRun);
}

const there = (path: string) =>
  stat(path).then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return false;
      throw error;
    },
  );

/** A tool counts as used when it left a mark, or when its own variables say where its settings are. */
async function used(client: Client, context: Context): Promise<boolean> {
  if (movedBy(client, context).length > 0) return true;
  const found = await Promise.all(client.marks(context).map(there));
  return found.includes(true);
}

/** A failure of one tool's file, told without stopping the others. */
function failureOf(error: unknown): CliError {
  if (error instanceof CliError) return error;
  const { code } = error as NodeJS.ErrnoException;
  if (typeof code !== "string") throw error;
  return new CliError(EXIT.other, `its settings could not be written (${code})`);
}

async function connectAll(input: Input, context: Context): Promise<Answer> {
  const found: [string, Client][] = [];
  for (const [name, client] of Object.entries(CLIENTS)) {
    if (await used(client, context)) found.push([name, client]);
  }
  if (found.length === 0) {
    const said = `No supported AI tool was found on this computer; name one with --client: ${NAMES}`;
    return { json: { clients: [] }, lines: [said] };
  }
  const asked = await askedOf(input, context);
  const clients: unknown[] = [];
  const lines: string[] = [];
  let exit: ExitCode | undefined;
  // One at a time, so a file two names point at is never written twice at once.
  for (const [name, client] of found) {
    try {
      const answer = await connectOne(context, name, client, asked);
      clients.push({ client: name, ...(answer.json as object) });
      lines.push(...answer.lines);
    } catch (error) {
      const failure = failureOf(error);
      clients.push({ client: name, error: failure.message });
      lines.push(`${name} failed: ${failure.message}`);
      exit ??= failure.exit;
    }
  }
  return { json: { clients }, lines, ...(exit === undefined ? {} : { exit }) };
}

async function run(input: Input, context: Context): Promise<Answer> {
  const given = textFlag(input, "client");
  if (input.flags.all === true) {
    if (given !== undefined) throw new CliError(EXIT.usage, "give --client or --all, not both");
    return connectAll(input, context);
  }
  const name = Object.hasOwn(ALIASES, given ?? "") ? (ALIASES[given ?? ""] ?? "") : (given ?? "");
  if (name === DESKTOP) return desktopSteps(await addressOf(input, context));
  const client = Object.hasOwn(CLIENTS, name) ? CLIENTS[name] : undefined;
  if (client === undefined) {
    throw new CliError(EXIT.usage, `name the client with --client: ${NAMES}; or use --all`);
  }
  return connectOne(context, name, client, await askedOf(input, context));
}

export const mcpConnect: Command = {
  name: "mcp connect",
  usage: "mcp connect (--client <name> | --all) [--server <url>] [--remove] [--dry-run] [--force]",
  options: {
    client: { type: "string" },
    all: { type: "boolean" },
    server: { type: "string" },
    remove: { type: "boolean" },
    "dry-run": { type: "boolean" },
    force: { type: "boolean" },
  },
  args: [],
  routes: [],
  run,
};
