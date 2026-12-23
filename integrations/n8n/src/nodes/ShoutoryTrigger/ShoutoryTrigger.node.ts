import type { HookContext, Item, Values, WebhookContext } from "../../host";
import { verifySignature } from "../../verify";
import { create, exists, kept, remove } from "./endpoint";
import { EVENTS } from "./events";

// Enough for the server's repeats of one delivery, without the workflow's data growing for ever.
const SEEN_KEPT = 200;

const urlOf = (context: HookContext): string => {
  const url = context.getNodeWebhookUrl("default");
  if (!url) throw new Error("n8n gave no webhook address");
  return url;
};

const forget = (data: Values): void => {
  delete data.endpointId;
  delete data.secret;
};

const webhookMethods = {
  default: {
    async checkExists(this: HookContext): Promise<boolean> {
      return exists(this, this.getWorkflowStaticData("node"), urlOf(this));
    },
    async create(this: HookContext): Promise<boolean> {
      const data = this.getWorkflowStaticData("node");
      const events = [this.getNodeParameter("events")].flat().map(String);
      const made = await create(this, urlOf(this), events);
      data.endpointId = made.id;
      data.secret = made.secret;
      return true;
    },
    async delete(this: HookContext): Promise<boolean> {
      const data = this.getWorkflowStaticData("node");
      const id = kept(data);
      if (id !== undefined) await remove(this, id);
      forget(data);
      return true;
    },
  },
};

const headerOf = (headers: Values, name: string): unknown =>
  Object.entries(headers).find(([key]) => key.toLowerCase() === name)?.[1];

/** Whether this event was passed on before. Its id is remembered when it was not. */
function isRepeat(data: Values, id: string): boolean {
  const seen = Array.isArray(data.seen) ? (data.seen as string[]) : [];
  if (seen.includes(id)) return true;
  data.seen = [...seen, id].slice(-SEEN_KEPT);
  return false;
}

export class ShoutoryTrigger {
  description = {
    displayName: "Shoutory Trigger",
    name: "shoutoryTrigger",
    group: ["trigger"],
    version: 1,
    description: "Starts a workflow on an event of your Shoutory server",
    defaults: { name: "Shoutory Trigger" },
    inputs: [],
    outputs: ["main"],
    credentials: [{ name: "shoutoryApi", required: true }],
    webhooks: [{ name: "default", httpMethod: "POST", responseMode: "onReceived", path: "webhook" }],
    properties: [
      {
        displayName: "Events",
        name: "events",
        type: "multiOptions",
        required: true,
        default: ["operation.failed"],
        options: EVENTS.map((name) => ({ name, value: name })),
      },
    ],
  };

  webhookMethods = webhookMethods;

  async webhook(this: WebhookContext): Promise<{ workflowData?: Item[][]; noWebhookResponse?: true }> {
    const data = this.getWorkflowStaticData("node");
    const { rawBody } = this.getRequestObject();
    const header = headerOf(this.getHeaderData(), "shoutory-signature");
    const now = Math.floor(Date.now() / 1000);
    if (!verifySignature({ header, secret: data.secret, rawBody, now })) {
      // The server records the delivery as failed, so whoever owns the endpoint sees it.
      this.getResponseObject().status(401).end();
      return { noWebhookResponse: true };
    }
    // Only what was signed is passed on.
    const event = JSON.parse(String(rawBody)) as Values;
    if (isRepeat(data, String(event.id))) return {};
    return { workflowData: [[{ json: event }]] };
  }
}
