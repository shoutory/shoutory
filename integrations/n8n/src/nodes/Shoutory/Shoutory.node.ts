import type { ExecuteContext, Item } from "../../host";
import { call, keyOf, segment } from "../../request";
import { PROPERTIES } from "./properties";

type Step = (context: ExecuteContext, item: number) => Promise<unknown>;

const reader = (context: ExecuteContext, item: number) => (name: string) =>
  String(context.getNodeParameter(name, item, "") ?? "");

/** A write whose key is made of the step and its whole input, so a retried execution writes once. */
async function write(context: ExecuteContext, item: number, path: string, body: unknown): Promise<unknown> {
  const { workspaceId } = await context.getCredentials("shoutoryApi");
  const repeatKey = reader(context, item)("repeatKey");
  return call(context, { method: "POST", path, body, key: keyOf(path, workspaceId, body, repeatKey) });
}

const postPath = (context: ExecuteContext, item: number, step: string): string =>
  `/posts/${segment(reader(context, item)("postId"), "Post ID")}/${step}`;

const STEPS: Record<string, Step> = {
  createDraft(context, item) {
    const read = reader(context, item);
    const variant = {
      channel_id: read("channelId"),
      locale: null,
      post_type: "text",
      text: read("text"),
      parts: [],
      settings: {},
      media: [],
    };
    return write(context, item, "/posts", { draft: { variants: [variant] } });
  },
  schedule(context, item) {
    const read = reader(context, item);
    const body = { local_due: read("localDue"), due_tz: read("timeZone") };
    return write(context, item, postPath(context, item, "schedule"), body);
  },
  publish(context, item) {
    // n8n sends no body for an empty object and the route needs one, so its own default is sent.
    return write(context, item, postPath(context, item, "publish"), { require_approval: false });
  },
  resumeThread(context, item) {
    const body = { channel_id: reader(context, item)("channelId") };
    return write(context, item, postPath(context, item, "resume"), body);
  },
};

export class Shoutory {
  description = {
    displayName: "Shoutory",
    name: "shoutory",
    group: ["output"],
    version: 1,
    subtitle: '={{$parameter["operation"]}}',
    description: "Draft, schedule and publish posts on your Shoutory server",
    defaults: { name: "Shoutory" },
    inputs: ["main"],
    outputs: ["main"],
    credentials: [{ name: "shoutoryApi", required: true }],
    properties: PROPERTIES,
  };

  async execute(this: ExecuteContext): Promise<Item[][]> {
    const done: Item[] = [];
    for (const item of this.getInputData().keys()) {
      const operation = String(this.getNodeParameter("operation", item));
      const step = STEPS[operation];
      if (!step) throw new Error(`there is no operation ${operation}`);
      done.push({ json: (await step(this, item)) as Item["json"], pairedItem: { item } });
    }
    return [done];
  }
}
