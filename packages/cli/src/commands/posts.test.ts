import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { json, removeDirectory, type Sent, temporaryDirectory } from "../../test/support/fakes.js";
import { printsBoth, runSignedIn } from "../../test/support/signed-in.js";
import { workspace } from "../../test/support/terminal.js";

let home = "";
beforeEach(async () => {
  home = await temporaryDirectory();
});
afterEach(() => removeDirectory(home));

const id = (n: number) => `01980000-0000-7000-8000-00000000000${n}`;
const [post, first, second, one, two, film] = [id(2), id(3), id(4), id(5), id(6), id(7)];
const base = `/api/v1/workspaces/${workspace}`;

const medium = (mime: string) => () => json({ data: { id: one, mime, state: "ready", reject_reason: null } });
const routes = {
  [`GET ${base}/media/${one}`]: medium("image/png"),
  [`GET ${base}/media/${two}`]: medium("image/jpeg"),
  [`GET ${base}/media/${film}`]: medium("video/mp4"),
  [`POST ${base}/posts`]: () => json({ data: { id: post, state: "draft", version_id: "v" } }, 201),
};

const create = (media: string[]) => [
  "posts",
  "create",
  "--channel",
  first,
  "--channel",
  second,
  "--text",
  "Hello",
  ...media.flatMap((medium) => ["--media", medium]),
];

const sentBody = (requests: Sent[]) =>
  JSON.parse(requests.find((sent) => sent.method === "POST")?.body ?? "{}");

describe("posts create", () => {
  it.each([
    ["no file", [], "text"],
    ["one image", [one], "image"],
    ["two images", [one, two], "multi_image"],
    ["one video", [film], "video"],
  ])("sends one variant per channel with the type of %s", async (_name, media, type) => {
    const run = await runSignedIn(home, create(media), routes);
    expect(run.exit).toBe(0);
    expect(run.written.stdout).toContain(post);
    const { variants } = sentBody(run.requests).draft;
    expect(variants.map((variant: { channel_id: string }) => variant.channel_id)).toEqual([first, second]);
    expect(variants[0]).toMatchObject({ locale: null, post_type: type, text: "Hello", parts: [] });
    // The alt text is left out, so the server copies each file's own.
    expect(variants[0].media).toStrictEqual(media.map((media_id) => ({ media_id, crop: null })));
    expect(run.requests.at(-1)?.headers.get("idempotency-key")).toMatch(/^[0-9a-f-]{36}$/);
  });

  it.each([
    ["a video with an image", [one, film]],
    ["two videos", [film, id(8)]],
  ])("refuses %s before it writes anything", async (_name, media) => {
    const run = await runSignedIn(home, create(media), {
      ...routes,
      [`GET ${base}/media/${id(8)}`]: medium("video/webm"),
    });
    expect(run.exit).toBe(6);
    expect(run.calls.filter((call) => call.startsWith("POST"))).toEqual([]);
  });

  it.each([
    ["no channel", ["posts", "create", "--text", "Hello"]],
    ["no text and no file", ["posts", "create", "--channel", first]],
  ])("is a usage error with %s", async (_name, argv) => {
    const run = await runSignedIn(home, argv, routes);
    expect(run.exit).toBe(2);
    expect(run.requests).toEqual([]);
  });
});

const scheduled = {
  outcome: "scheduled",
  post_id: post,
  state: "scheduled",
  due_at: "2027-01-02T08:00:00Z",
  due_tz: "Africa/Cairo",
  local_due: "2027-01-02T10:00",
  request_id: null,
};

describe("posts schedule", () => {
  const schedule = ["posts", "schedule", post, "--at", "2027-01-02T10:00"];
  const route = { [`POST ${base}/posts/${post}/schedule`]: () => json({ data: scheduled }) };

  it.each([
    ["the time alone", [], { local_due: "2027-01-02T10:00" }],
    [
      "the zone and the fold",
      ["--tz", "Africa/Cairo", "--fold", "later"],
      { local_due: "2027-01-02T10:00", due_tz: "Africa/Cairo", fold: "later" },
    ],
    ["--require-approval", ["--require-approval"], { local_due: "2027-01-02T10:00", require_approval: true }],
  ])("sends %s", async (_name, flags, body) => {
    const run = await runSignedIn(home, [...schedule, ...flags], route);
    expect(run.exit).toBe(0);
    expect(sentBody(run.requests)).toEqual(body);
    expect(run.written.stdout).toContain("2027-01-02T10:00");
  });

  it("says that a post waits for approval", async () => {
    const waiting = { ...scheduled, outcome: "needs_approval", request_id: id(9) };
    const run = await runSignedIn(home, schedule, {
      [`POST ${base}/posts/${post}/schedule`]: () => json({ data: waiting }),
    });
    expect(run.written.stdout).toContain("approval");
  });

  it.each([
    ["no time", ["posts", "schedule", post]],
    ["another fold", [...schedule, "--fold", "both"]],
  ])("is a usage error with %s", async (_name, argv) => {
    const run = await runSignedIn(home, argv, route);
    expect(run.exit).toBe(2);
    expect(run.requests).toEqual([]);
  });
});

const postPath = `${base}/posts/${post}`;
const found = () => Response.json({ data: { id: post, state: "scheduled" } }, { headers: { etag: '"v1"' } });
const removal = {
  [`GET ${postPath}`]: found,
  [`DELETE ${postPath}`]: () => new Response(null, { status: 204 }),
};
const remove = ["posts", "delete", post];
const deleted = (calls: string[]) => calls.filter((call) => call.startsWith("DELETE"));

describe("posts delete", () => {
  it("sends the version it read, after the post id is typed back", async () => {
    const asked: string[] = [];
    const ask = (question: string) => {
      asked.push(question);
      return Promise.resolve(` ${post}\n`);
    };
    const run = await runSignedIn(home, remove, removal, { ask });
    expect(run.exit).toBe(0);
    expect(asked.join()).toContain(post);
    const sent = run.requests.at(-1);
    expect(sent?.method).toBe("DELETE");
    expect(sent?.headers.get("if-match")).toBe('"v1"');
    expect(sent?.headers.get("idempotency-key")).toBeTruthy();
  });

  it.each(["yes", "", `${post}0`])("does nothing when %j is typed", async (typed) => {
    const run = await runSignedIn(home, remove, removal, { ask: () => Promise.resolve(typed) });
    expect(run.exit).toBe(2);
    expect(deleted(run.calls)).toEqual([]);
  });

  it("refuses without --yes where nobody can be asked, before any request", async () => {
    const run = await runSignedIn(home, remove, removal);
    expect(run.exit).toBe(2);
    expect(run.written.stderr).toContain("--yes");
    expect(run.requests).toEqual([]);
  });

  it("asks nothing with --yes", async () => {
    const run = await runSignedIn(home, [...remove, "--yes"], removal);
    expect(run.exit).toBe(0);
    expect(deleted(run.calls)).toHaveLength(1);
  });

  // The server names each reason. This sign-in is a key, which refuses --allow-delete.
  it.each([
    ["the policy does not allow it", { reason: "agent_kind_not_allowed" }, "Settings > Agents"],
    ["the key may not", { reason: "scope_missing" }, "create a key that has it."],
  ])("says what to do next when %s", async (_name, details, next) => {
    const error = { code: "forbidden", message: "The request is not allowed.", details, requestId: "req-1" };
    const run = await runSignedIn(home, [...remove, "--yes"], {
      ...removal,
      [`DELETE ${postPath}`]: () => json({ error }, 403),
    });
    expect(run.exit).toBe(4);
    expect(run.written.stderr).toContain(next);
    expect(run.written.stderr).not.toContain("--allow-delete");
  });
});

describe("posts delete of a published post", () => {
  it.each([
    ["ok", `Deletion asked for: post ${post} is published.`],
    ["needs_approval", `Deletion of post ${post} waits for approval; the post is published.`],
  ])("says what a %s answer means", async (outcome, line) => {
    const data = { post_id: post, operation_ids: [], outcome, request_id: null, state: "published" };
    const run = await runSignedIn(home, [...remove, "--yes"], {
      ...removal,
      [`DELETE ${postPath}`]: () => json({ data }, 202),
    });
    expect(run.exit).toBe(0);
    expect(run.written.stdout).toContain(line);
  });
});

describe("posts resume", () => {
  const resumed = {
    outcome: "resumed",
    post_id: post,
    state: "publishing",
    variants: [{ variant_id: "v1", locale: null, next_part_index: 2 }],
  };

  it("sends the channel and prints where each version goes on", async () => {
    const run = await runSignedIn(home, ["posts", "resume", post, "--channel", first], {
      [`POST ${postPath}/resume`]: () => json({ data: resumed }, 202),
    });
    expect(run.exit).toBe(0);
    expect(JSON.parse(run.requests.at(-1)?.body ?? "{}")).toEqual({ channel_id: first });
    expect(run.requests.at(-1)?.headers.get("idempotency-key")).toBeTruthy();
    expect(run.written.stdout).toContain("part 3");
  });

  it("is a usage error without a channel", async () => {
    const run = await runSignedIn(home, ["posts", "resume", post], {});
    expect(run.exit).toBe(2);
    expect(run.requests).toEqual([]);
  });
});

const listed = "01980000-0000-7000-8000-0000000000a1";
const reading = {
  [`GET ${base}/posts`]: () =>
    json({
      data: [{ id: listed, state: "scheduled", excerpt: "Hello\nthere" }],
      meta: { next_cursor: "p2" },
    }),
  [`GET ${base}/posts/${listed}`]: () =>
    json({
      data: {
        id: listed,
        state: "scheduled",
        targets: [
          { channel_id: "c1", schedule_state: "scheduled", local_due: "2027-01-02T10:00", due_tz: "UTC" },
          {
            channel_id: "c2",
            schedule_state: "settled",
            operation: { state: "failed", reason_code: "content_refused" },
          },
          {
            channel_id: "c3",
            schedule_state: "settled",
            operation: { state: "published", reason_code: null },
          },
        ],
      },
    }),
};

describe("posts list and posts status", () => {
  it.each([
    [
      "posts list, one page",
      ["posts", "list"],
      [listed, "scheduled", "Hello there", "--cursor p2"],
      [listed],
    ],
    [
      "posts status",
      ["posts", "status", listed],
      [listed, "scheduled", "c1", "2027-01-02T10:00", "UTC"],
      [listed],
    ],
    [
      "posts status, how each send ended",
      ["posts", "status", listed],
      ["c2  settled  failed: content_refused", "c3  settled  published\n"],
      [listed, "c2", "c3"],
    ],
  ])("prints %s", async (_name, argv, expected, ids) => {
    await printsBoth(home, argv, reading, { expected, ids });
  });

  it("says a post was removed from the network once every published channel was", async () => {
    const gone = (channel_id: string, presence: string) => ({
      channel_id,
      schedule_state: "settled",
      published_at: "2027-01-02T10:00:00Z",
      presence,
    });
    const run = await runSignedIn(home, ["posts", "status", listed], {
      ...reading,
      [`GET ${base}/posts/${listed}`]: () =>
        json({ data: { id: listed, state: "published", targets: [gone("c4", "removed_at_provider")] } }),
    });
    expect(run.written.stdout).toContain("published  then removed from the network");
    expect(run.written.stdout).toContain("published 2027-01-02T10:00:00Z  removed from the network");
  });
});

describe("posts status of a held send", () => {
  it.each([
    ["held_restore", "held after a restore"],
    ["held_client", "a client put it on hold"],
    ["held_media", "a file is not ready or was not accepted"],
    ["held_queue_paused", "its queue is paused"],
    ["over_budget", "over the agent's daily limit"],
    ["held_by_something_newer", "held_by_something_newer"],
  ])("says in words why a send is held: %s", async (hold_reason, words) => {
    const targets = [{ channel_id: "c5", schedule_state: "scheduled", hold_reason }];
    const run = await runSignedIn(home, ["posts", "status", listed], {
      ...reading,
      [`GET ${base}/posts/${listed}`]: () => json({ data: { id: listed, state: "scheduled", targets } }),
    });
    expect(run.written.stdout).toContain(`held: ${words}\n`);
  });
});

describe("what posts list and posts status send", () => {
  it("sends the status, limit and cursor it was given", async () => {
    const flags = ["--status", "draft", "--limit", "5", "--cursor", "p2"];
    const run = await runSignedIn(home, ["posts", "list", ...flags], reading);
    expect(run.exit).toBe(0);
    const sent = new URL(run.requests.at(-1)?.url ?? "");
    expect(Object.fromEntries(sent.searchParams)).toEqual({ status: "draft", limit: "5", cursor: "p2" });
  });

  it("refuses a post id that is not an id, before any request", async () => {
    const run = await runSignedIn(home, ["posts", "status", "../../me"], {});
    expect(run.exit).toBe(2);
    expect(run.requests).toEqual([]);
  });
});
