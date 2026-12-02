import { randomUUID } from "node:crypto";
import { SealedSecret } from "@shoutory/core/crypto";
import { manifestSchema } from "@shoutory/provider-sdk/manifest";
import { fixtureOAuthManifest } from "@shoutory/testkit/fixture-oauth/manifest";
import { createFixtureAdapter } from "@shoutory/testkit/fixture-provider/adapter";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addWorkspaceMember,
  seedChannel,
  seedOrganization,
  seedWorkspace,
  signedUser,
} from "../support/tenancy.js";
import { type Fixture, PEPPER, startFixture } from "./auth/harness.js";

// A template or an idea starts a draft: no schedule, the labels of the template that still exist, the channels that can
// still be reached, and one draft per ask. A conversion links its draft to the idea, and a deleted idea is not converted.
const manifest = manifestSchema.parse({
  ...fixtureOAuthManifest,
  providerDefault: { max_length: 280, sensitive: false, tag: "x" },
});
let fx: Fixture;
let ws: string;
let cookie: string;
let live: string;
let second: string;
let keyNo = 0;
const key = () => `drafts-key-${++keyNo}`;
const send = (method: string, path: string, body?: unknown, idem = true) =>
  fx.request(path, {
    method,
    headers: { cookie, ...(idem ? { "idempotency-key": key() } : {}) },
    ...(body === undefined ? {} : { body }),
  });
const base = () => `/api/v1/workspaces/${ws}`;
const dataOf = async (answer: Response) => ((await answer.json()) as { data: Record<string, unknown> }).data;
const errorOf = async (answer: Response) =>
  ((await answer.json()) as { error?: { code: string; details?: Record<string, unknown> } }).error;
const rows = async (sql: string, params: unknown[] = []) =>
  (await fx.admin((client) => client.query(sql, params))).rows;
const variantOf = (channel: string, text: string, media: object[] = []) => ({
  channel_id: channel,
  locale: null,
  post_type: "text",
  text,
  parts: [],
  settings: {},
  media,
});

beforeAll(async () => {
  fx = await startFixture({
    channels: {
      providers: {
        fixture_oauth: {
          adapter: createFixtureAdapter({ baseUrl: "http://127.0.0.1:1", clientId: "c" }),
          manifest,
        },
      },
      fetch,
      pepper: new SealedSecret(PEPPER),
    },
  });
  const founder = await signedUser(fx, "drafts-founder");
  ws = await seedWorkspace(fx, await seedOrganization(fx, founder.id));
  await addWorkspaceMember(fx, ws, founder.id, "owner");
  cookie = founder.cookie;
  live = await seedChannel(fx, ws, "connected", "drafts-live", "fixture_oauth");
  second = await seedChannel(fx, ws, "connected", "drafts-second", "fixture_oauth");
});
afterAll(() => fx.close());

async function template(variants: object[], labelIds: string[] = []): Promise<string> {
  const made = await send("POST", `${base()}/templates`, {
    name: `template-${randomUUID()}`,
    draft: { variants },
    label_ids: labelIds,
  });
  expect(made.status).toBe(201);
  return (await dataOf(made)).id as string;
}
async function label(): Promise<string> {
  const made = await send("POST", `${base()}/labels`, { name: `label-${randomUUID()}`, colour: "blue" });
  expect(made.status).toBe(201);
  return (await dataOf(made)).id as string;
}
const apply = (id: string) => send("POST", `${base()}/templates/${id}/apply`, {});
const postCount = async () => Number((await rows("SELECT count(*) AS n FROM app.posts"))[0]?.n);

describe("a template", () => {
  it("is saved without media", async () => {
    const id = await template([
      variantOf(live, "Hello", [{ media_id: randomUUID(), alt_text: null, crop: null }]),
    ]);
    const [stored] = await rows("SELECT snapshot FROM app.templates WHERE id = $1", [id]);
    expect(stored?.snapshot.variants[0].media).toEqual([]);
  });

  it("that loses its media becomes a text post, so it can be applied", async () => {
    const made = await send("POST", `${base()}/templates`, {
      name: `template-${randomUUID()}`,
      draft: {
        variants: [
          {
            ...variantOf(live, "Picture", [{ media_id: randomUUID(), alt_text: null, crop: null }]),
            post_type: "image",
          },
        ],
      },
    });
    const id = (await dataOf(made)).id as string;
    const [stored] = await rows("SELECT snapshot FROM app.templates WHERE id = $1", [id]);
    expect(stored?.snapshot.variants[0].post_type).toBe("text");
    expect((await apply(id)).status).toBe(201);
  });

  it("is renamed without looking at its channels again, so a channel gone since does not stop it", async () => {
    const channel = await seedChannel(fx, ws, "connected", `drafts-gone-${randomUUID()}`, "fixture_oauth");
    const id = await template([variantOf(channel, "Soon gone")]);
    await rows("DELETE FROM app.channels WHERE id = $1", [channel]);
    const renamed = await send("PUT", `${base()}/templates/${id}`, { name: "Renamed", version: 1 });
    expect(renamed.status).toBe(200);
    const [row] = await rows("SELECT name, snapshot FROM app.templates WHERE id = $1", [id]);
    expect([row?.name, row?.snapshot.variants[0].text]).toEqual(["Renamed", "Soon gone"]);
  });

  it("starts a draft with no schedule, the text of each variant and the labels it names", async () => {
    const [one, two] = [await label(), await label()];
    const id = await template([variantOf(live, "Weekly {{name}}"), variantOf(second, "Second")], [one, two]);
    const made = await apply(id);
    expect(made.status).toBe(201);
    const draft = await dataOf(made);
    expect(draft.dropped).toEqual([]);
    const [post] = await rows("SELECT status FROM app.posts WHERE id = $1", [draft.id]);
    const variants = await rows(
      "SELECT text, schedule_state, due_at FROM app.post_variants WHERE post_id = $1 ORDER BY text",
      [draft.id],
    );
    const labels = await rows("SELECT label_id FROM app.post_labels WHERE post_id = $1 ORDER BY label_id", [
      draft.id,
    ]);
    expect(post?.status).toBe("draft");
    expect(variants).toEqual([
      { text: "Second", schedule_state: "draft", due_at: null },
      { text: "Weekly {{name}}", schedule_state: "draft", due_at: null },
    ]);
    expect(labels.map((row) => row.label_id)).toEqual([one, two].sort());
  });
});

const auditOf = async (action: string, resource: string) =>
  rows("SELECT resource_id, metadata FROM app.audit_logs WHERE action = $1 AND resource_id = $2", [
    action,
    resource,
  ]);

describe("the audit of a draft made from saved text", () => {
  it("names the template applied as the resource and the draft in the details", async () => {
    const id = await template([variantOf(live, "Audited")]);
    const draft = await dataOf(await apply(id));
    const found = await auditOf("template.applied", id);
    expect(found.map((row) => row.metadata)).toEqual([{ post_id: draft.id }]);
  });

  it("names the idea converted as the resource and the draft in the details", async () => {
    const id = await idea("Audited idea");
    const draft = await dataOf(await convert(id, [live]));
    const found = await auditOf("idea.converted", id);
    expect(found.map((row) => row.metadata)).toEqual([{ post_id: draft.id }]);
  });
});

describe("a template that has changed under it", () => {
  it("drops a label deleted since, and a channel that can no longer be reached, and names the channel", async () => {
    const [kept, gone] = [await label(), await label()];
    const channel = await seedChannel(fx, ws, "connected", `drafts-off-${randomUUID()}`, "fixture_oauth");
    const id = await template([variantOf(live, "Kept"), variantOf(channel, "Off")], [kept, gone]);
    await rows("DELETE FROM app.labels WHERE id = $1", [gone]);
    await rows("UPDATE app.channels SET connection_state = 'disabled' WHERE id = $1", [channel]);
    const draft = await dataOf(await apply(id));
    expect(draft.dropped).toEqual([channel]);
    const labels = await rows("SELECT label_id FROM app.post_labels WHERE post_id = $1", [draft.id]);
    const variants = await rows("SELECT channel_id FROM app.post_variants WHERE post_id = $1", [draft.id]);
    expect([labels.map((row) => row.label_id), variants.map((row) => row.channel_id)]).toEqual([
      [kept],
      [live],
    ]);
  });

  it("with no channel left is refused 422 no_channel_left and makes no draft", async () => {
    const channel = await seedChannel(fx, ws, "connected", `drafts-dead-${randomUUID()}`, "fixture_oauth");
    const id = await template([variantOf(channel, "Dead")]);
    await rows("UPDATE app.channels SET connection_state = 'disabled' WHERE id = $1", [channel]);
    const before = await postCount();
    const refused = await apply(id);
    const error = await errorOf(refused);
    expect([refused.status, error?.details?.reason]).toEqual([422, "no_channel_left"]);
    expect(await postCount()).toBe(before);
  });
});

async function idea(title: string, body = ""): Promise<string> {
  const made = await send("POST", `${base()}/ideas`, { title, body });
  expect(made.status).toBe(201);
  return (await dataOf(made)).id as string;
}
const convert = (id: string, channels: string[]) =>
  send("POST", `${base()}/ideas/${id}/convert`, { channel_ids: channels });
const linked = async (id: string) =>
  (await rows("SELECT post_id FROM app.idea_posts WHERE idea_id = $1 ORDER BY created_at", [id])).map(
    (row) => row.post_id as string,
  );

describe("an idea", () => {
  it("converts to a draft whose text is the title, a blank line and the body, on each channel picked", async () => {
    const id = await idea("Launch day", "Tell everyone");
    const made = await convert(id, [live, second]);
    expect(made.status).toBe(201);
    const draft = await dataOf(made);
    const variants = await rows("SELECT text, post_type FROM app.post_variants WHERE post_id = $1", [
      draft.id,
    ]);
    expect(variants).toEqual([
      { text: "Launch day\n\nTell everyone", post_type: "text" },
      { text: "Launch day\n\nTell everyone", post_type: "text" },
    ]);
    expect(await linked(id)).toEqual([draft.id]);
  });

  it("converted twice makes two drafts, each linked, and the idea is converted", async () => {
    const id = await idea("Twice");
    const first = await dataOf(await convert(id, [live]));
    const again = await dataOf(await convert(id, [live]));
    expect(first.id).not.toBe(again.id);
    expect(await linked(id)).toEqual([first.id, again.id]);
    const [row] = await rows("SELECT status FROM app.ideas WHERE id = $1", [id]);
    expect(row?.status).toBe("converted");
  });

  it("deleted is not converted, and a draft already made from it stays", async () => {
    const id = await idea("Gone");
    const draft = await dataOf(await convert(id, [live]));
    expect((await send("DELETE", `${base()}/ideas/${id}`)).status).toBe(200);
    const before = await postCount();
    const refused = await convert(id, [live]);
    expect([refused.status, (await errorOf(refused))?.code]).toEqual([404, "not_found"]);
    expect(await postCount()).toBe(before);
    expect(await rows("SELECT id FROM app.posts WHERE id = $1", [draft.id])).toHaveLength(1);
    expect(await linked(id)).toEqual([]);
  });

  it("leaves out a channel that is not the workspace's or cannot be reached, and names it", async () => {
    const id = await idea("Named");
    const foreign = randomUUID();
    const draft = await dataOf(await convert(id, [live, foreign]));
    expect(draft.dropped).toEqual([foreign]);
  });
});
