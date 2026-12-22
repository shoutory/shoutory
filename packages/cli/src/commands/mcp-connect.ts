import { readCredential } from "../auth/store.js";
import { type Answer, type Command, type Context, type Input, textFlag } from "../command.js";
import { CliError, EXIT } from "../errors.js";
import { parseServerUrl } from "../http.js";
import { CLIENTS, type Client } from "../mcp/clients.js";
import { type Change, ENTRY, editJson } from "../mcp/entry.js";
import { editToml, tomlBlock } from "../mcp/toml-entry.js";
import { readConfig, writeConfig } from "../mcp/write-config.js";

const DESKTOP = "claude-desktop";
const NAMES = [...Object.keys(CLIENTS), DESKTOP].join(", ");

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

/** Our own entry as it would be written, and nothing else of the file. */
function preview(client: Client, file: string, change: Change): Answer {
  const { entry } = change;
  const json = { file, entry: entry ?? null, dryRun: true };
  if (entry === undefined) return { json, lines: [`Would remove the ${ENTRY} entry from ${file}.`] };
  const block =
    client.format === "toml"
      ? tomlBlock(entry)
      : JSON.stringify({ mcpServers: { [ENTRY]: entry } }, null, 2).split("\n");
  return { json, lines: [`Would write to ${file}:`, ...block] };
}

async function apply(context: Context, client: Client, change: Change, dryRun: boolean): Promise<Answer> {
  const file = client.file(context);
  const config = await readConfig(file);
  const edit = client.format === "toml" ? editToml : editJson;
  const next = edit(config.text, change);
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

async function run(input: Input, context: Context): Promise<Answer> {
  const name = textFlag(input, "client") ?? "";
  const client = Object.hasOwn(CLIENTS, name) ? CLIENTS[name] : undefined;
  if (client === undefined && name !== DESKTOP) {
    throw new CliError(EXIT.usage, `name the client with --client: ${NAMES}`);
  }
  const remove = input.flags.remove === true;
  if (client === undefined) return desktopSteps(await addressOf(input, context));
  const entry = remove ? undefined : client.entry(await addressOf(input, context));
  const change = { entry, force: input.flags.force === true };
  return apply(context, client, change, input.flags["dry-run"] === true);
}

export const mcpConnect: Command = {
  name: "mcp connect",
  usage: "mcp connect --client <name> [--server <url>] [--remove] [--dry-run] [--force]",
  options: {
    client: { type: "string" },
    server: { type: "string" },
    remove: { type: "boolean" },
    "dry-run": { type: "boolean" },
    force: { type: "boolean" },
  },
  args: [],
  routes: [],
  run,
};
