import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { json, removeDirectory, temporaryDirectory } from "../../test/support/fakes.js";
import { runSignedIn } from "../../test/support/signed-in.js";
import { workspace } from "../../test/support/terminal.js";

let home = "";
beforeEach(async () => {
  home = await temporaryDirectory();
});
afterEach(() => removeDirectory(home));

const id = (n: number) => `01980000-0000-7000-8000-00000000000${n}`;
const [post, version, first, second, picture, older] = [id(2), id(3), id(4), id(5), id(6), id(7)];
const base = `/api/v1/workspaces/${workspace}/posts/${post}`;

const variant = (channel_id: string, text: string) => ({
  id: id(8),
  channel_id,
  locale: null,
  post_type: "image",
  text,
  parts: [],
  settings: {},
  media: [{ position: 0, media_id: picture, alt_text: "A lake", crop: null }],
});
const sentAs = (channel_id: string, text: string) => {
  const { id: _id, media, ...rest } = variant(channel_id, text);
  return { ...rest, media: media.map(({ position: _position, ...medium }) => medium) };
};
const target = (channel_id: string, published: boolean, actions: string[]) => ({
  channel_id,
  locale: null,
  published_at: published ? "2026-12-01T08:00:00.000Z" : null,
  actions,
});
const draftTargets = [target(first, false, ["schedule"]), target(second, false, ["schedule"])];
const partlyPublished = [target(first, true, ["edit"]), target(second, false, ["schedule"])];

const reading = (targets: object[]) => ({
  [`GET ${base}`]: () => {
    const data = {
      id: post,
      state: "draft",
      targets,
      variants: [variant(first, "One"), variant(second, "Two")],
    };
    return json({ data }, 200, { etag: `"${version}"` });
  },
});
const patched = (pending: string[]) => () =>
  json({ data: { id: post, version_id: id(9), pending_changes: pending } });
const edited = (outcome: string) => () =>
  json({ data: { id: post, version_id: id(9), operation_ids: outcome === "ok" ? [id(1)] : [], outcome } });

async function edit(argv: string[], routes: Parameters<typeof runSignedIn>[2]) {
  const run = await runSignedIn(home, ["posts", "edit", post, ...argv], routes);
  const writes = run.requests.filter((one) => one.method !== "GET");
  const [sent] = writes;
  const variants = sent === undefined ? undefined : JSON.parse(sent.body).draft.variants;
  return { ...run, writes, sent, variants };
}

async function draftFile(variants: object[]) {
  const path = join(home, "draft.json");
  await writeFile(path, JSON.stringify({ id: post, current_version_id: older, variants, targets: [] }));
  return path;
}

describe("posts edit of a post nobody has seen yet", () => {
  const routes = (pending: string[] = []) => ({
    ...reading(draftTargets),
    [`PATCH ${base}`]: patched(pending),
  });

  it("changes the text of every channel on the version read, and keeps each file's description", async () => {
    const run = await edit(["--text", "New words"], routes());
    expect([run.exit, run.sent?.headers.get("if-match")]).toEqual([0, `"${version}"`]);
    expect(run.variants).toEqual([sentAs(first, "New words"), sentAs(second, "New words")]);
    expect(run.written.stdout).toContain("nothing was sent to a network");
  });

  it("says the old text still goes out when the post is scheduled", async () => {
    const run = await edit(["--text", "New words"], routes([id(8)]));
    expect(run.written.stdout).toContain("the old text still goes out until you schedule it again");
  });

  it("takes a draft as posts status --json prints it, on the version named", async () => {
    const path = await draftFile([variant(first, "From a file")]);
    const run = await edit(["--file", path, "--if-version", older], routes());
    expect([run.exit, run.sent?.headers.get("if-match")]).toEqual([0, `"${older}"`]);
    expect(run.variants).toEqual([sentAs(first, "From a file")]);
  });

  it("leaves out of a file's draft what the file leaves out, and keeps a null it says", async () => {
    const media = [
      { media_id: picture, crop: null },
      { media_id: older, alt_text: null, crop: null },
    ];
    const path = await draftFile([{ ...variant(first, "From a file"), media: media as never }]);
    const run = await edit(["--file", path, "--if-version", older], routes());
    expect(run.variants[0].media).toStrictEqual(media);
  });

  it.each([
    ["--file without --if-version", async () => ["--file", await draftFile([])], "--if-version"],
    [
      "--file beside --text",
      async () => ["--file", "a.json", "--if-version", older, "--text", "x"],
      "--file",
    ],
    ["--if-version without --file", async () => ["--text", "x", "--if-version", older], "--if-version"],
    ["nothing to change", async () => [], "--text"],
  ])("refuses %s, and sends nothing", async (_name, argv, words) => {
    const run = await edit(await argv(), routes());
    expect([run.exit, run.calls.filter((call) => !call.startsWith("GET"))]).toEqual([2, []]);
    expect(run.written.stderr).toContain(words);
  });
});

const card = { uri: "https://example.test/a", title: "A page", description: "About a page" };
const carded = (channel_id: string) => ({
  ...variant(channel_id, "One"),
  post_type: "text",
  media: [],
  card,
});

describe("posts edit of a post with a link card", () => {
  const routes = (targets: object[]) => ({
    [`GET ${base}`]: () => {
      const data = { id: post, state: "draft", targets, variants: [carded(first), carded(second)] };
      return json({ data }, 200, { etag: `"${version}"` });
    },
    [`PATCH ${base}`]: patched([]),
    [`POST ${base}/edit`]: edited("ok"),
  });
  const cards = (variants: { card?: unknown }[]) => variants.map((one) => one.card);

  it.each([
    ["a draft", draftTargets],
    ["a partly published post", partlyPublished],
  ])("keeps the card of %s when only the text changes", async (_name, targets) => {
    const run = await edit(["--text", "New words"], routes(targets));
    expect(cards(run.variants)).toEqual([card, card]);
  });

  it("keeps the card a file holds", async () => {
    const path = await draftFile([carded(first)]);
    const run = await edit(["--file", path, "--if-version", older], routes(draftTargets));
    expect(cards(run.variants)).toEqual([card]);
  });

  it("drops the card when files are added", async () => {
    const got = () => json({ data: { id: older, mime: "image/png" } });
    const media = { [`GET /api/v1/workspaces/${workspace}/media/${older}`]: got };
    const run = await edit(["--media", older], { ...routes(draftTargets), ...media });
    expect([run.exit, cards(run.variants)]).toEqual([0, [undefined, undefined]]);
  });
});

describe("posts edit of a post that is partly published", () => {
  const routes = (outcome: string) => ({
    ...reading(partlyPublished),
    [`POST ${base}/edit`]: edited(outcome),
  });

  it("sends every channel to the edit route and changes only those that can be edited", async () => {
    const run = await edit(["--text", "Fixed"], routes("ok"));
    expect([run.calls.at(-1), run.sent?.headers.has("idempotency-key")]).toEqual([`POST ${base}/edit`, true]);
    expect(run.variants).toEqual([sentAs(first, "Fixed"), sentAs(second, "Two")]);
    expect(run.written.stdout).toContain("is being changed on the networks");
    expect(run.written.stdout).toContain(`Left as it is: channel ${second}`);
  });

  it("says a change that waits for approval changed nothing yet", async () => {
    const run = await edit(["--text", "Fixed"], routes("needs_approval"));
    expect([run.exit, run.written.stdout]).toEqual([0, expect.stringContaining("waits for approval")]);
    expect(run.written.stdout).not.toContain("is being changed");
  });

  it("prints the way out when another change already waits", async () => {
    const details = { reason: "request_already_open" };
    const refused = () => json({ error: { code: "conflict", message: "It conflicts.", details } }, 409);
    const run = await edit(["--text", "Fixed"], { ...routes("ok"), [`POST ${base}/edit`]: refused });
    expect(run.written.stderr).toContain("Withdraw it in the web app or have it decided, then try again.");
  });

  it("refuses a file that leaves out a channel that can be edited, and sends nothing", async () => {
    const path = await draftFile([variant(second, "Two")]);
    const run = await edit(["--file", path, "--if-version", version], routes("ok"));
    expect([run.exit, run.writes]).toEqual([6, []]);
    expect(run.written.stderr).toContain(first);
  });

  it("sends nothing when no published channel can be edited", async () => {
    const run = await edit(["--text", "x"], reading([target(first, true, []), target(second, false, [])]));
    expect([run.exit, run.writes]).toEqual([6, []]);
  });
});
