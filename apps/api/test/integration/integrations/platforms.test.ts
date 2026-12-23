import { spawnSync } from "node:child_process";
import { createHmac, randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { strayFields } from "../../support/body-fields.js";
import {
  n8nAction,
  n8nContext,
  n8nTriggerNode,
  type Options,
  release,
  repository,
  runAction,
  type Values,
  zapierApp,
  zapierZ,
} from "../../support/integration-hosts.js";
import {
  endpoints,
  type IntegrationsWorld,
  postCount,
  startIntegrationsWorld,
} from "../../support/integrations-world.js";
import { dropEndpoints, makeEndpoint } from "../../support/webhook-world.js";

let world: IntegrationsWorld;
beforeAll(async () => {
  // A failed build shows in each n8n test, as a module that cannot be found.
  spawnSync("pnpm", ["exec", "tsc", "-b", "integrations/n8n"], {
    cwd: repository,
    shell: process.platform === "win32",
  });
  world = await startIntegrationsWorld();
}, 60_000);
afterAll(async () => world.close());
beforeEach(async () => dropEndpoints(world.w));

const credentials = () => ({ serverUrl: world.origin, apiKey: world.key, workspaceId: world.w.ws });
const authData = () => ({ server: world.origin, api_key: world.key, workspace_id: world.w.ws });
const DUE = { localDue: "2099-01-05T09:00", timeZone: "UTC" };

interface Step {
  readonly text: string;
  readonly repeatKey?: string;
}
// Each platform's steps: make a draft, and schedule it. Each resolves to the post's id and the keys it sent.
interface Platform {
  create(step: Step): Promise<{ post: string; keys: string[] }>;
  schedule(post: string): Promise<string[]>;
  publish(post: string): Promise<Values>;
}

const straysOf = (requests: Options[]) =>
  requests.flatMap(({ method = "GET", url = "", body }) =>
    body === undefined ? [] : strayFields(method, url, body),
  );

const keysOf = (requests: Options[]) =>
  requests
    .flatMap((request) => Object.entries(request.headers ?? {}))
    .filter(([name]) => name.toLowerCase() === "idempotency-key")
    .map(([, value]) => value);

async function n8nRun(parameters: Values) {
  const context = n8nContext({ credentials: credentials(), parameters });
  const [items] = await n8nAction().execute.call(context);
  expect(JSON.stringify(items)).not.toContain(world.key);
  expect(straysOf(context.requests)).toEqual([]);
  return { json: items?.[0]?.json ?? {}, keys: keysOf(context.requests) };
}

async function zapierStep(name: string, inputData: Values, z = zapierZ()) {
  const step = zapierApp().creates[name];
  if (step === undefined) throw new Error(`no Zapier step ${name}`);
  return step.operation.perform(z, { authData: authData(), inputData });
}

async function zapierRun(name: string, inputData: Values) {
  const z = zapierZ();
  const json = await zapierStep(name, inputData, z);
  expect(JSON.stringify(json)).not.toContain(world.key);
  expect(straysOf(z.requests)).toEqual([]);
  return { json, keys: keysOf(z.requests) };
}

const PLATFORMS: Record<string, Platform> = {
  n8n: {
    async create({ text, repeatKey }) {
      const parameters = { operation: "createDraft", channelId: world.w.channel, text, repeatKey };
      const { json, keys } = await n8nRun(parameters);
      return { post: String(json.id), keys };
    },
    async schedule(postId) {
      return (await n8nRun({ operation: "schedule", postId, ...DUE })).keys;
    },
    async publish(postId) {
      return (await n8nRun({ operation: "publish", postId })).json;
    },
  },
  Zapier: {
    async create({ text, repeatKey }) {
      const input = { channel_id: world.w.channel, text, repeat_key: repeatKey };
      const { json, keys } = await zapierRun("create_draft", input);
      return { post: String(json.id), keys };
    },
    async schedule(post_id) {
      const input = { post_id, local_due: DUE.localDue, due_tz: DUE.timeZone };
      return (await zapierRun("schedule_post", input)).keys;
    },
    async publish(post_id) {
      return (await zapierRun("publish_post", { post_id })).json;
    },
  },
};

describe.each(Object.entries(PLATFORMS))("%s", (name, platform) => {
  it("creates and schedules, and a repeated step makes nothing new", async () => {
    const before = await postCount(world.w);
    const first = await platform.create({ text: `${name} once` });
    const second = await platform.create({ text: `${name} once` });
    expect([second.post, second.keys]).toEqual([first.post, first.keys]);
    const scheduled = await platform.schedule(first.post);
    expect(await platform.schedule(first.post)).toEqual(scheduled);
    expect(scheduled).not.toEqual(first.keys);
    expect(await postCount(world.w)).toBe(before + 1);
  });

  it("publishes a draft", async () => {
    const { post } = await platform.create({ text: `${name} now` });
    expect(await platform.publish(post)).toMatchObject({ post_id: post, outcome: "scheduled" });
  });

  it("makes a second post for a changed repeat key", async () => {
    const before = await postCount(world.w);
    const first = await platform.create({ text: `${name} again`, repeatKey: "1" });
    const second = await platform.create({ text: `${name} again`, repeatKey: "2" });
    expect(second.post).not.toBe(first.post);
    expect(await postCount(world.w)).toBe(before + 2);
  });
});

it("the Action makes one post for a re-run and a second for a changed repeat key", async () => {
  const event = release({ id: 90 });
  const inputs = {
    server: world.origin,
    "api-key": world.key,
    "workspace-id": world.w.ws,
    "channel-id": world.w.channel,
    mode: "schedule",
    "schedule-at": "2099-01-05T09:00:00Z",
  };
  const before = await postCount(world.w);
  const first = await runAction(inputs, event);
  const second = await runAction(inputs, event);
  expect([first.code, second.code], second.log).toEqual([0, 0]);
  expect(second.outputs["post-id"]).toBe(first.outputs["post-id"]);
  const third = await runAction({ ...inputs, "repeat-key": "2" }, event);
  expect(third.outputs["post-id"]).not.toBe(first.outputs["post-id"]);
  expect(await postCount(world.w)).toBe(before + 2);
});

const failedEvent = () =>
  JSON.stringify({
    id: randomUUID(),
    type: "operation.failed",
    data: { operation_id: randomUUID(), kind: "publish", post_id: randomUUID() },
  });
const signed = (secret: string, body: string) => {
  const t = Math.floor(Date.now() / 1000);
  return `t=${t},v1=${createHmac("sha256", secret).update(`${t}.${body}`).digest("hex")}`;
};
const HOOK = "https://hooks.example.test/in";

// A trigger as its platform drives it. `state` is what the platform keeps between calls.
interface Trigger {
  subscribe(): Promise<{ state: Values; endpoint: string; secret: string }>;
  receive(state: Values, header: string, body: string): Promise<Values[]>;
  unsubscribe(state: Values): Promise<void>;
  resume(post: string): Promise<Options[]>;
}

function n8nTrigger(staticData: Values = {}, request?: { headers: Values; rawBody: Buffer; body: unknown }) {
  const context = n8nContext({
    credentials: credentials(),
    parameters: { events: ["operation.failed"] },
    staticData,
    webhookUrl: HOOK,
    ...(request ? { request } : {}),
  });
  return { node: n8nTriggerNode(), context };
}

const zapierBundle = (change: Values = {}) => ({
  authData: authData(),
  inputData: { events: ["operation.failed"] },
  targetUrl: HOOK,
  ...change,
});
const zapierOperation = () => zapierApp().triggers.new_event.operation;

const TRIGGERS: Record<string, Trigger> = {
  n8n: {
    async subscribe() {
      const { node, context } = n8nTrigger();
      const methods = node.webhookMethods.default;
      expect(await methods.checkExists.call(context)).toBe(false);
      expect(await methods.create.call(context)).toBe(true);
      const state = context.staticData;
      return { state, endpoint: String(state.endpointId), secret: String(state.secret) };
    },
    async receive(state, header, body) {
      const headers = { "shoutory-signature": header };
      const request = { headers, rawBody: Buffer.from(body), body: JSON.parse(body) };
      const { node, context } = n8nTrigger(state, request);
      const answer = await node.webhook.call(context);
      return (answer.workflowData?.[0] ?? []).map((item) => item.json);
    },
    async unsubscribe(state) {
      const { node, context } = n8nTrigger(state);
      expect(await node.webhookMethods.default.delete.call(context)).toBe(true);
    },
    async resume(postId) {
      const parameters = { operation: "resumeThread", postId, channelId: world.w.channel };
      const context = n8nContext({ credentials: credentials(), parameters });
      // There is no thread to resume, so the answer is a refusal; what is asked is what matters.
      await n8nAction()
        .execute.call(context)
        .catch((error: unknown) => expect(error).toBeInstanceOf(Error));
      return context.requests;
    },
  },
  Zapier: {
    async subscribe() {
      const state = await zapierOperation().performSubscribe(zapierZ(), zapierBundle());
      return { state, endpoint: String(state.id), secret: String(state.secret) };
    },
    async receive(subscribeData, header, body) {
      const rawRequest = { headers: { "Http-Shoutory-Signature": header }, content: body };
      const bundle = zapierBundle({ subscribeData, rawRequest, cleanedRequest: JSON.parse(body) });
      return zapierOperation().perform(zapierZ(), bundle);
    },
    async unsubscribe(subscribeData) {
      await zapierOperation().performUnsubscribe(zapierZ(), zapierBundle({ subscribeData }));
    },
    async resume(post_id) {
      const z = zapierZ();
      await zapierStep("resume_thread", { post_id, channel_id: world.w.channel }, z).catch((error: unknown) =>
        expect(error).toBeInstanceOf(Error),
      );
      return z.requests;
    },
  },
};

describe.each(Object.entries(TRIGGERS))("the %s trigger", (_name, trigger) => {
  it("subscribes to the events it names, fires on a failed operation and unsubscribes", async () => {
    const { state, endpoint, secret } = await trigger.subscribe();
    const [made] = await endpoints(world.w);
    expect([made?.id, made?.event_types]).toEqual([endpoint, ["operation.failed"]]);
    const body = failedEvent();
    const rows = await trigger.receive(state, signed(secret, body), body);
    expect(rows.map((row) => row.id)).toEqual([JSON.parse(body).id]);
    expect(JSON.stringify(rows)).not.toContain(secret);
    expect(JSON.stringify(rows)).not.toContain(world.key);
    await trigger.unsubscribe(state);
    expect(await endpoints(world.w)).toEqual([]);
  });

  it("replaces its endpoint when the secret of the first answer is lost", async () => {
    const first = await trigger.subscribe();
    const second = await trigger.subscribe();
    expect(second.endpoint).not.toBe(first.endpoint);
    expect(second.secret).toMatch(/^whsec_/);
    expect((await endpoints(world.w)).map((one) => one.id)).toEqual([second.endpoint]);
  });

  it("deletes nothing when two endpoints match its address", async () => {
    await trigger.subscribe();
    await makeEndpoint(world.w, { url: `${HOOK}?other=1`, events: ["post.created"] });
    await expect(trigger.subscribe()).rejects.toThrow(/endpoint/i);
    expect(await endpoints(world.w)).toHaveLength(2);
  });

  it("asks to resume a thread with a key", async () => {
    const post = randomUUID();
    const requests = await trigger.resume(post);
    const [request] = requests.filter((one) => String(one.url).endsWith(`/posts/${post}/resume`));
    expect(request?.method).toBe("POST");
    expect(request?.body).toEqual({ channel_id: world.w.channel });
    expect(straysOf(requests)).toEqual([]);
    expect(keysOf(requests)).toHaveLength(1);
  });
});

it("the n8n trigger takes no endpoint of another address for its own, and leaves it", async () => {
  const { state } = await (TRIGGERS.n8n as Trigger).subscribe();
  const has = (webhookUrl: string) => {
    const context = n8nContext({ credentials: credentials(), staticData: state, webhookUrl });
    return n8nTriggerNode().webhookMethods.default.checkExists.call(context);
  };
  expect(await has(HOOK)).toBe(true);
  expect(await has("https://moved.example.test/in")).toBe(false);
  expect(await endpoints(world.w)).toHaveLength(1);
});

it("the n8n trigger fires once for one event id", async () => {
  const trigger = TRIGGERS.n8n as Trigger;
  const { state, secret } = await trigger.subscribe();
  const body = failedEvent();
  expect(await trigger.receive(state, signed(secret, body), body)).toHaveLength(1);
  expect(await trigger.receive(state, signed(secret, body), body)).toEqual([]);
});
