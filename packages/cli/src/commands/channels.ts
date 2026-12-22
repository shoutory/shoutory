import { z } from "zod";
import type { Command, Context, Input } from "../command.js";
import { CliError, EXIT } from "../errors.js";
import type { Api } from "../http.js";
import { openBrowser } from "../programs.js";
import { read, signedInApi, workspaceOf } from "./signed-in.js";

const channel = z.looseObject({
  id: z.string(),
  display_name: z.string(),
  provider_id: z.string(),
  handle: z.string().nullish(),
  connection_state: z.string(),
});
const channelPage = z.object({
  data: z.array(channel),
  meta: z.object({ next_cursor: z.string().nullable() }),
});

type Channel = z.infer<typeof channel>;

const MAX_PAGES = 100;

async function allChannels(api: Api & { token: string }, workspace: string): Promise<Channel[]> {
  const found: Channel[] = [];
  let query = "";
  for (let pages = 0; pages < MAX_PAGES; pages += 1) {
    const { data, meta } = await read(api, `/api/v1/workspaces/${workspace}/channels${query}`, channelPage);
    found.push(...data);
    if (meta.next_cursor === null) return found;
    query = `?cursor=${encodeURIComponent(meta.next_cursor)}`;
  }
  throw new CliError(EXIT.other, "the server did not end the list of channels");
}

async function runList(input: Input, context: Context) {
  const api = await signedInApi(context);
  const channels = await allChannels(api, await workspaceOf(input, api));
  const line = (one: Channel) =>
    [one.id, one.display_name, one.handle ?? "", one.provider_id, one.connection_state].join("  ");
  return {
    json: { channels },
    lines: channels.length === 0 ? ["No channel is connected."] : channels.map(line),
  };
}

export const channelsList: Command = {
  name: "channels list",
  usage: "channels list [--workspace <id>]",
  options: { workspace: { type: "string" } },
  args: [],
  routes: ["GET /api/v1/workspaces/{workspace_id}/channels"],
  run: runList,
};

const LOOK_MS = 5000;
const WAIT_MS = 10 * 60_000;
const AWAY = new Set(["needs_reconnect", "disconnected", "revoked_by_provider", "pending_confirmation"]);

/** A channel that is new, or back from having to be connected again. */
function arrived(before: ReadonlyMap<string, string>, now: readonly Channel[]): Channel | undefined {
  return now.find((one) => {
    const was = before.get(one.id);
    if (was === one.connection_state) return false;
    if (one.connection_state === "pending_confirmation") return true;
    return one.connection_state === "connected" && (was === undefined || AWAY.has(was));
  });
}

function ended(found: Channel) {
  const line =
    found.connection_state === "connected"
      ? `Connected: ${found.display_name} (${found.id})`
      : `${found.display_name} is waiting for confirmation; confirm it on the channels page.`;
  return { json: { channel: found }, lines: [line] };
}

async function show(context: Context, page: string): Promise<void> {
  context.say(`Connect the channel at: ${page}`);
  try {
    await openBrowser(context, page);
  } catch (error) {
    if (!(error instanceof CliError)) throw error;
    context.say("The browser could not be opened; open the address yourself.");
  }
}

async function runConnect(input: Input, context: Context) {
  const api = await signedInApi(context);
  const workspace = await workspaceOf(input, api);
  const first = await allChannels(api, workspace);
  const before = new Map(first.map((one) => [one.id, one.connection_state]));
  await show(context, `${api.server.origin}/w/${workspace}/channels`);
  const deadline = context.now() + WAIT_MS;
  while (context.now() < deadline) {
    await context.sleep(LOOK_MS);
    const found = arrived(before, await allChannels(await signedInApi(context), workspace));
    if (found !== undefined) return ended(found);
  }
  throw new CliError(EXIT.other, "no channel was connected within 10 minutes");
}

export const channelsConnect: Command = {
  name: "channels connect",
  usage: "channels connect [--workspace <id>]",
  options: { workspace: { type: "string" } },
  args: [],
  routes: ["GET /api/v1/workspaces/{workspace_id}/channels"],
  run: runConnect,
};
