import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { argsFor, call, keyFor, type McpWorld, startMcpWorld } from "../../support/mcp-world.js";
import {
  bearer,
  dataOf,
  errorOf,
  idem,
  plantPost,
  postsPath,
  send,
  variantOf,
} from "../../support/public-posts-world.js";
import { expectedOf, restDraft, VALIDATE_CASES, verdictSaid } from "../../support/validate-cases.js";

// A tool that writes a post takes the settings of each channel and the later parts of a thread, checked as v1 does.
let w: McpWorld;
let writer: string;
beforeAll(async () => {
  w = await startMcpWorld();
  writer = (await keyFor(w, ["posts:read", "posts:schedule", "drafts:create", "channels:read"])).key;
}, 120_000);
afterAll(() => w.fx.close());

const wrong = () => [{ channel_id: w.channel, values: { sensitive: "yes" } }];
const good = () => [{ channel_id: w.channel, values: { sensitive: true } }];
const variantsOf = async (post: string) =>
  (await dataOf(await send(w, "GET", postsPath(w.ws, `/${post}`), { headers: bearer(writer) })))
    .variants as Array<{ settings: Record<string, unknown>; parts: Array<{ text: string }> }>;
const create = (extra: Record<string, unknown>) =>
  call(w, writer, "create_draft", { ...argsFor("create_draft", w.ws, w.channel), ...extra });
const validate = (extra: Record<string, unknown>) =>
  call(w, writer, "validate_post", { ...argsFor("validate_post", w.ws, w.channel), ...extra });
const update = async (extra: Record<string, unknown>) => {
  const planted = await plantPost(w, "draft");
  return call(w, writer, "update_post", {
    ...argsFor("update_post", w.ws, w.channel),
    post_id: planted.post,
    version_id: planted.version,
    ...extra,
  });
};

// A post written through v1, with the version an edit has to name.
const written = async (change: object) =>
  dataOf(
    await send(w, "POST", postsPath(w.ws), {
      headers: { ...bearer(writer), ...idem() },
      body: { draft: { variants: [{ ...variantOf(w.channel), ...change }] } },
    }),
  );

describe("a setting the channel does not take", () => {
  it("is refused by v1 with the reason the tools must give", async () => {
    const answer = await send(w, "POST", postsPath(w.ws), {
      headers: { ...bearer(writer), ...idem() },
      body: { draft: { variants: [{ ...variantOf(w.channel), settings: { sensitive: "yes" } }] } },
    });
    expect((await errorOf(answer))?.details?.reason).toBe("settings_type");
  });

  it.each([
    ["create_draft", () => create({ settings: wrong() })],
    ["update_post", () => update({ settings: wrong() })],
  ])("is refused by %s with the same reason", async (_tool, ask) => {
    expect((await ask()).error?.message).toContain("(settings_type)");
  });

  it("is refused on its own row of create_posts with the same reason", async () => {
    const args = argsFor("create_posts", w.ws, w.channel);
    const rows = [{ channel_ids: [w.channel], text: "row with a wrong setting", settings: wrong() }];
    const made = await call(w, writer, "create_posts", { ...args, rows });
    expect(made.data?.rows?.[0]?.reason).toContain("(settings_type)");
  });
});

describe("validate_post says what the validate route says", () => {
  it.each(VALIDATE_CASES)("gives the same verdict for $name", async (row) => {
    const rest = await send(w, "POST", postsPath(w.ws, "/validate"), {
      headers: bearer(writer),
      body: restDraft(row, variantOf(w.channel, row.text)),
    });

    const tool = await validate({
      text: row.text,
      ...(row.parts ? { parts: row.parts } : {}),
      ...(row.settings ? { settings: [{ channel_id: w.channel, values: row.settings }] } : {}),
    });

    expect(tool.isError).toBe(false);
    expect(verdictSaid(tool.data ?? {})).toEqual(expectedOf(row, w.channel));
    expect(verdictSaid(tool.data ?? {})).toEqual(verdictSaid(await dataOf(rest)));
  });
});

describe("settings and a thread", () => {
  it("go in by create_draft and come back as they went", async () => {
    const made = await create({ settings: good(), parts: ["second part", "third part"] });
    expect(made.data?.outcome).toBe("drafted");
    const [variant] = await variantsOf(made.data?.post_id as string);
    expect(variant?.settings).toMatchObject({ sensitive: true });
    expect(variant?.parts.map((part) => part.text)).toEqual(["second part", "third part"]);
  });

  it("go in by a row of create_posts and by update_post", async () => {
    const rows = [{ channel_ids: [w.channel], text: "a thread row", parts: ["row part"], settings: good() }];
    const args = argsFor("create_posts", w.ws, w.channel);
    const made = await call(w, writer, "create_posts", { ...args, rows });
    const edited = await update({ parts: ["edited part"], settings: good() });
    const posts = [made.data?.rows?.[0]?.post_id, edited.data?.post_id] as string[];
    const parts = await Promise.all(posts.map(async (post) => (await variantsOf(post))[0]?.parts));
    expect(parts.map((list) => list?.map((part) => part.text))).toEqual([["row part"], ["edited part"]]);
  });

  it("refuses settings for a channel the call does not name, and takes those it names", async () => {
    expect((await create({ settings: good() })).data?.outcome).toBe("drafted");
    const other = [{ channel_id: w.otherChannel, values: { sensitive: true } }];
    const refused = await create({ settings: other });
    expect([refused.isError, refused.data?.post_id]).toEqual([true, undefined]);
    expect(refused.error?.message).toContain("channel");
  });
});

describe("what update_post leaves standing", () => {
  it("changes only the setting update_post was given", async () => {
    const made = await written({ settings: { sensitive: true, tag: "kept" } });
    await call(w, writer, "update_post", {
      ...argsFor("update_post", w.ws, w.channel),
      post_id: made.id,
      version_id: made.version_id,
      settings: [{ channel_id: w.channel, values: { sensitive: false } }],
    });
    expect((await variantsOf(made.id as string))[0]?.settings).toMatchObject({
      sensitive: false,
      tag: "kept",
    });
  });

  it("removes a setting update_post was given as null, and keeps the others", async () => {
    const made = await written({ settings: { sensitive: true, tag: "kept" } });
    const answer = await call(w, writer, "update_post", {
      ...argsFor("update_post", w.ws, w.channel),
      post_id: made.id,
      version_id: made.version_id,
      settings: [{ channel_id: w.channel, values: { sensitive: null } }],
    });
    expect(answer.isError).toBe(false);
    expect((await variantsOf(made.id as string))[0]?.settings).toEqual({ tag: "kept" });
  });

  it.each([
    ["new later posts", ["new one", "new two"], ["a first comment", "new one", "new two"]],
    ["an empty list", [], ["a first comment"]],
  ])("keeps the first comment where update_post is given %s", async (_name, texts, after) => {
    const parts = [
      { kind: "first_comment", text: "a first comment" },
      { kind: "thread_reply", text: "old reply" },
    ];
    const made = await written({ parts });
    await call(w, writer, "update_post", {
      ...argsFor("update_post", w.ws, w.channel),
      post_id: made.id,
      version_id: made.version_id,
      parts: texts,
    });
    expect((await variantsOf(made.id as string))[0]?.parts.map((part) => part.text)).toEqual(after);
  });

  it.each([
    [
      "create_draft",
      (twice: unknown) => create({ settings: twice }),
      "Give each channel's settings once, and only for channels in channel_ids",
    ],
    ["update_post", (twice: unknown) => update({ settings: twice }), "Give each channel's settings once."],
  ])("refuses one channel's settings given twice, on %s", async (_tool, ask, words) => {
    const refused = await ask([...good(), ...good()]);
    expect([refused.isError, refused.error?.message]).toEqual([true, expect.stringContaining(words)]);
  });
});

describe("a new part for a post that is already published", () => {
  // A published post takes no save at all, and the edit of what was published takes no new part.
  it("is refused with words that say the network keeps the old post, and the edit refuses it too", async () => {
    const planted = await plantPost(w, "published");
    const saved = await call(w, writer, "update_post", {
      ...argsFor("update_post", w.ws, w.channel),
      post_id: planted.post,
      version_id: planted.version,
      text: "hello",
      parts: ["a new part"],
    });
    expect(saved.error?.message).toContain("(use_edit)");
    expect(saved.error?.next_step).toMatch(/network still shows/i);
    const parts = [{ kind: "thread_reply", text: "a new part" }];
    const draft = { variants: [{ ...variantOf(w.channel), parts }] };
    const edit = await send(w, "POST", postsPath(w.ws, `/${planted.post}/edit`), {
      headers: { ...bearer(writer), ...idem(), "if-match": `"${planted.version}"` },
      body: { draft },
    });
    expect((await errorOf(edit))?.details?.reason).toBe("not_editable_after_publish");
  });
});
