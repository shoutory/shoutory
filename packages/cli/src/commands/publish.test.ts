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

const post = "01980000-0000-7000-8000-000000000002";
const version = "01980000-0000-7000-8000-000000000003";
const base = `/api/v1/workspaces/${workspace}/posts/${post}`;
const HOSTILE = "safe\u001b[31mred\u009b\u202eflip";
const routes = {
  [`GET ${base}`]: () =>
    json({ data: { id: post, state: "draft", variants: [], targets: [] } }, 200, { etag: `"${version}"` }),
  [`POST ${base}/publish`]: () => json({ data: { post_id: post, outcome: "scheduled", state: "scheduled" } }),
};

describe("S posts publish", () => {
  it("S sends nothing without a terminal and without --yes", async () => {
    const run = await runSignedIn(home, ["posts", "publish", post], routes);
    expect(run.calls.filter((call) => call.startsWith("POST"))).toEqual([]);
    expect(run.written.stderr).toContain("--yes");
  });

  it("S sends the version it showed", async () => {
    const run = await runSignedIn(home, ["posts", "publish", post, "--yes"], routes);
    const sent = run.requests.find((one) => one.method === "POST");
    expect([run.exit, sent?.headers.get("if-match")]).toEqual([0, `"${version}"`]);
  });
});

describe("what posts publish says", () => {
  const answering = (outcome: string) => ({
    ...routes,
    [`POST ${base}/publish`]: () => json({ data: { post_id: post, outcome, state: "scheduled" } }),
  });

  it.each([
    ["scheduled", "is queued to publish; it is not published yet"],
    ["needs_approval", "waits for approval; it is not published"],
  ])("never says published for %s", async (outcome, words) => {
    const run = await runSignedIn(home, ["posts", "publish", post, "--yes"], answering(outcome));
    expect([run.exit, run.written.stdout]).toEqual([0, expect.stringContaining(words)]);
  });

  it.each([
    ["the post id", post, 1],
    ["anything else", "yes", 0],
  ])("at a terminal shows the text and sends on %s only", async (_typed, typed, sends) => {
    const asked: string[] = [];
    const ask = async (question: string) => {
      asked.push(question);
      return typed;
    };
    const shown = {
      ...answering("scheduled"),
      [`GET ${base}`]: () => {
        const variants = [{ channel_id: post, locale: null, text: "Words going out", parts: [], media: [] }];
        const data = { id: post, state: "draft", variants };
        return json({ data }, 200, { etag: `"${version}"` });
      },
    };
    const run = await runSignedIn(home, ["posts", "publish", post], shown, { ask });
    expect(run.written.stdout).toContain("Words going out");
    expect(asked).toHaveLength(1);
    expect(run.calls.filter((call) => call.startsWith("POST"))).toHaveLength(sends);
  });

  it("at a terminal shows the language, every part and the files that go out", async () => {
    const variant = {
      channel_id: post,
      locale: "ar",
      text: "Words going out",
      parts: [
        { kind: "thread_reply", text: "Second of the thread" },
        { kind: "first_comment", text: "A comment below" },
      ],
      media: [{ media_id: version }, { media_id: workspace }],
    };
    const shown = {
      ...routes,
      [`GET ${base}`]: () =>
        json({ data: { id: post, state: "draft", variants: [variant] } }, 200, { etag: `"${version}"` }),
    };
    const run = await runSignedIn(home, ["posts", "publish", post], shown, { ask: async () => "no" });
    for (const line of [
      `channel ${post} (ar): Words going out`,
      "thread_reply: Second of the thread",
      "first_comment: A comment below",
      `2 file(s): ${version}, ${workspace}`,
    ])
      expect(run.written.stdout).toContain(line);
  });
});

describe("what posts publish asks about", () => {
  it("at a terminal shows each channel's settings and each file's alt text", async () => {
    const variant = {
      channel_id: post,
      locale: null,
      text: "Words going out",
      parts: [],
      settings: { visibility: "public" },
      media: [
        { media_id: version, alt_text: "A lake at dawn" },
        { media_id: workspace, alt_text: null },
      ],
    };
    const shown = {
      ...routes,
      [`GET ${base}`]: () =>
        json({ data: { id: post, state: "draft", variants: [variant] } }, 200, { etag: `"${version}"` }),
    };
    const run = await runSignedIn(home, ["posts", "publish", post], shown, { ask: async () => "no" });
    expect(run.written.stdout).toContain('settings: {"visibility":"public"}');
    expect(run.written.stdout).toContain(`alt text of ${version}: A lake at dawn`);
    expect(run.written.stdout).not.toContain(`alt text of ${workspace}`);
  });
});

describe("what posts publish asks about a link card", () => {
  it("at a terminal shows the card's title and address", async () => {
    const card = { uri: "https://example.test/a", title: "A page", description: "About it" };
    const variant = { channel_id: post, locale: null, text: "Words", parts: [], media: [], card };
    const shown = {
      ...routes,
      [`GET ${base}`]: () =>
        json({ data: { id: post, state: "draft", variants: [variant] } }, 200, { etag: `"${version}"` }),
    };
    const run = await runSignedIn(home, ["posts", "publish", post], shown, { ask: async () => "no" });
    expect(run.written.stdout).toContain("link card: A page (https://example.test/a)");
  });
});

describe("S a draft file that cannot be read", () => {
  it("S is refused without repeating its text, and nothing is sent", async () => {
    const path = join(home, "draft.json");
    await writeFile(path, `{ "draft": ${HOSTILE}`);
    const run = await runSignedIn(home, ["posts", "create", "--file", path], routes);
    expect(run.exit).not.toBe(0);
    expect(run.calls.filter((call) => call.startsWith("POST"))).toEqual([]);
    // Refused for what the file holds, not because the option is unknown.
    expect(run.written.stderr).not.toContain("command line could not be read");
    const marks = ["\u001b", "\u009b", "\u202e", "safe"];
    expect(marks.filter((mark) => run.written.stderr.includes(mark))).toEqual([]);
  });
});

describe("S server text on a terminal", () => {
  it("S loses its control and bidi characters", async () => {
    const error = { code: "conflict", message: HOSTILE };
    const run = await runSignedIn(home, ["posts", "publish", post, "--yes"], {
      ...routes,
      [`POST ${base}/publish`]: () => json({ error }, 409),
    });
    expect(run.written.stderr).toContain("safe");
    expect(["\u001b", "\u009b", "\u202e"].filter((mark) => run.written.stderr.includes(mark))).toEqual([]);
  });
});
