import { SealedSecret } from "@shoutory/core/crypto";
import { manifestSchema } from "@shoutory/provider-sdk/manifest";
import { fixtureOAuthManifest } from "@shoutory/testkit/fixture-oauth/manifest";
import { createFixtureAdapter } from "@shoutory/testkit/fixture-provider/adapter";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type BoardPlanted, type BoardSpec, plantBoardPost, plantDrafts } from "../support/board-plant.js";
import {
  addWorkspaceMember,
  seedChannel,
  seedOrganization,
  seedWorkspace,
  signedUser,
  unique,
} from "../support/tenancy.js";
import { type Fixture, PEPPER, startFixture } from "./auth/harness.js";

// The board read: one column of posts a call, each card with the moves the server has an action for. The security floor
// is who may move a reviewed post, what a viewer is told, and that nothing of another workspace is ever shown.
type User = { id: string; cookie: string };
interface Move {
  column: string;
  variant_ids: string[];
}
interface Approval {
  request_id: string;
  step: number;
  step_count: number;
  stale: boolean;
  can_withdraw: boolean;
}
interface Card {
  id: string;
  moves: Move[];
  move_reason: string | null;
  approval?: Approval;
  targets: { variant_id: string; actions: string[] }[];
}
interface Page {
  data: Card[];
  meta: { next_cursor: string | null; approval_policy: boolean };
}

const SEATS = ["owner", "admin", "editor", "other_editor", "approver", "viewer"] as const;
const manifest = manifestSchema.parse(fixtureOAuthManifest);
let fx: Fixture;
const users: Record<string, User> = {};
const user = (name: string): User => {
  const found = users[name];
  if (!found) throw new Error(`no user ${name}`);
  return found;
};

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
  for (const seat of [...SEATS, "founder", "foreign"]) users[seat] = await signedUser(fx, `board-${seat}`);
}, 60_000);
afterAll(() => fx.close());

interface Home {
  ws: string;
  channels: string[];
}
// A workspace of its own for each test, so a page never holds another test's posts.
async function home(): Promise<Home> {
  const ws = await seedWorkspace(fx, await seedOrganization(fx, user("founder").id));
  for (const seat of SEATS) await addWorkspaceMember(fx, ws, user(seat).id, seat.replace("other_", ""));
  const channels = [];
  for (let at = 0; at < 2; at++)
    channels.push(await seedChannel(fx, ws, "connected", unique("board-channel"), "fixture_oauth"));
  return { ws, channels };
}

const board = (who: User, ws: string, query: string) =>
  fx.request(`/api/v1/workspaces/${ws}/board?${query}`, { headers: { cookie: who.cookie } });
const page = async (who: User, ws: string, query: string): Promise<Page> => {
  const answer = await board(who, ws, query);
  expect(answer.status).toBe(200);
  return (await answer.json()) as Page;
};
const cardOf = async (who: User, h: Home, column: string, planted: BoardPlanted): Promise<Card | undefined> =>
  (await page(who, h.ws, `column=${column}&limit=100`)).data.find((card) => card.id === planted.post);
const plant = (h: Home, spec: Omit<BoardSpec, "author"> & { author?: string }) =>
  plantBoardPost(fx, h.ws, { author: user("editor").id, ...spec });

const scheduled = (channel: string) => ({ channel, scheduleState: "scheduled", opState: "pending" });
const published = (channel: string) => ({
  channel,
  scheduleState: "settled",
  opState: "published",
  effect: "confirmed",
});

describe("who may read the board and what it tells them", () => {
  it("a viewer reads the board and gets no moves", async () => {
    const h = await home();
    const live = await plant(h, {
      status: "scheduled",
      targets: [{ channel: h.channels[0] as string, scheduleState: "scheduled", opState: "pending" }],
    });
    const viewer = await cardOf(user("viewer"), h, "scheduled", live);
    expect([viewer?.moves, viewer?.move_reason, viewer?.targets.flatMap((target) => target.actions)]).toEqual(
      [[], null, []],
    );
    const editor = await cardOf(user("editor"), h, "scheduled", live);
    expect(editor?.moves).toEqual([{ column: "draft", variant_ids: live.variants }]);
  });

  it("another workspace's id answers nothing", async () => {
    const h = await home();
    const mine = await plant(h, { status: "draft", targets: [{ channel: h.channels[0] as string }] });
    expect((await board(user("owner"), h.ws, "column=draft")).status).toBe(200);
    const foreign = await board(user("foreign"), h.ws, "column=draft");
    const body = (await foreign.json()) as { error?: { code: string } };
    expect([foreign.status, body.error?.code]).toEqual([404, "not_found"]);
    expect(JSON.stringify(body)).not.toContain(mine.post);
  });

  it("a foreign cursor yields an empty page", async () => {
    const h = await home();
    const theirs = await home();
    const [foreign] = await plantDrafts(fx, theirs.ws, theirs.channels[0] as string, user("editor").id, 1);
    await plantDrafts(fx, h.ws, h.channels[0] as string, user("editor").id, 3);
    const whole = await page(user("owner"), h.ws, "column=draft");
    expect(whole.data).toHaveLength(3);
    const answer = await page(user("owner"), h.ws, `column=draft&cursor=${foreign}`);
    expect([answer.data, answer.meta.next_cursor]).toEqual([[], null]);
  });
});

describe("paging and the column name", () => {
  it.each([
    ["draft", "draft", 3, 2, [2, 1]],
    ["scheduled", "scheduled", 4, 2, [2, 2, 0]],
    ["needs_attention", "needs_attention", 5, 5, [5, 0]],
  ])(
    "the %s column pages by cursor (%s: %i posts, %i a page)",
    async (column, status, count, limit, pages) => {
      const h = await home();
      const expected = await plantDrafts(fx, h.ws, h.channels[0] as string, user("editor").id, count, status);
      const seen: string[] = [];
      const sizes: number[] = [];
      let cursor = "";
      for (let at = 0; at < pages.length; at++) {
        const next = await page(user("viewer"), h.ws, `column=${column}&limit=${limit}${cursor}`);
        sizes.push(next.data.length);
        seen.push(...next.data.map((card) => card.id));
        cursor = next.meta.next_cursor ? `&cursor=${next.meta.next_cursor}` : "";
      }
      expect([sizes, seen]).toEqual([pages, expected]);
    },
  );

  it.each([["column=bogus"], ["column=archived"], ["limit=10"]])(
    "a missing or unknown column is refused with 400 (%s)",
    async (query) => {
      const h = await home();
      const answer = await board(user("owner"), h.ws, query);
      expect(answer.status).toBe(400);
    },
  );
});

describe("the moves the server allows", () => {
  it("a post with a scheduled and a published target gets no move and post_in_flight", async () => {
    const h = await home();
    const [first, second] = h.channels as [string, string];
    const mixed = await plant(h, {
      status: "partially_published",
      targets: [scheduled(first), published(second)],
    });
    const card = await cardOf(user("editor"), h, "needs_attention", mixed);
    expect([card?.moves, card?.move_reason]).toEqual([[], "post_in_flight"]);
  });

  it("a needs_approval target in a scheduled post keeps its column and lists the move of both targets", async () => {
    const h = await home();
    const [first, second] = h.channels as [string, string];
    const planted = await plant(h, {
      status: "scheduled",
      targets: [scheduled(first), { channel: second, scheduleState: "needs_approval" }],
    });
    const card = await cardOf(user("editor"), h, "scheduled", planted);
    expect([card?.moves, card?.move_reason]).toEqual([
      [{ column: "draft", variant_ids: planted.variants }],
      null,
    ]);
  });
});

describe("the reason of a post with no movable target", () => {
  it.each([
    [
      "published",
      [{ scheduleState: "settled", opState: "published", effect: "confirmed" }],
      "post_published",
    ],
    [
      "in flight",
      [{ scheduleState: "in_progress", opState: "dispatching", effect: "possible" }],
      "post_in_flight",
    ],
    [
      "of unknown outcome",
      [{ scheduleState: "in_progress", opState: "unknown_external_state", effect: "possible" }],
      "post_unknown_state",
    ],
    [
      "in flight and of unknown outcome: the unknown one first",
      [
        { scheduleState: "in_progress", opState: "dispatching", effect: "possible" },
        { scheduleState: "in_progress", opState: "unknown_external_state", effect: "possible" },
      ],
      "post_unknown_state",
    ],
    [
      "in flight and published: the one in flight first",
      [
        { scheduleState: "settled", opState: "published", effect: "confirmed" },
        { scheduleState: "in_progress", opState: "dispatching", effect: "possible" },
      ],
      "post_in_flight",
    ],
  ])("a post with no movable target (%s) answers its own reason", async (_what, targets, reason) => {
    const h = await home();
    const planted = await plant(h, {
      status: "needs_attention",
      targets: targets.map((target, at) => ({ channel: h.channels[at] as string, ...target })),
    });
    const card = await cardOf(user("editor"), h, "needs_attention", planted);
    expect([card?.moves, card?.move_reason]).toEqual([[], reason]);
  });
});

describe("a move the server has no action for", () => {
  it("a move without a server action for that transition is refused with the reason, and nothing moves", async () => {
    const h = await home();
    const [first, second] = h.channels as [string, string];
    const mixed = await plant(h, {
      status: "partially_published",
      targets: [
        { channel: first, scheduleState: "in_progress", opState: "dispatching", effect: "possible" },
        published(second),
      ],
    });
    const card = await cardOf(user("editor"), h, "needs_attention", mixed);
    expect([card?.moves, card?.move_reason]).toEqual([[], "post_in_flight"]);
    const refused = await fx.request(`/api/v1/workspaces/${h.ws}/posts/${mixed.post}/unschedule`, {
      method: "POST",
      headers: { cookie: user("editor").cookie, "idempotency-key": unique("board-key") },
      body: { variant_ids: mixed.variants },
    });
    const body = (await refused.json()) as { error?: { code: string; details?: { reason?: string } } };
    expect([refused.status, body.error?.code, body.error?.details?.reason]).toEqual([
      409,
      "conflict",
      "post_in_flight",
    ]);
    const states = await fx.admin(async (client) =>
      (
        await client.query(
          "SELECT schedule_state FROM app.post_variants WHERE post_id = $1 ORDER BY channel_id",
          [mixed.post],
        )
      ).rows.map((row) => row.schedule_state as string),
    );
    expect(states.sort()).toEqual(["in_progress", "settled"]);
  });
});

const waiting = (h: Home, state: string, over: Partial<BoardSpec["review"] & object> = {}) => ({
  status: state === "changes_requested" ? "changes_requested" : "in_review",
  targets: [{ channel: h.channels[0] as string, scheduleState: "needs_approval" }],
  review: {
    state,
    requestedBy: user("editor").id,
    approver: user("approver").id,
    ...over,
  },
});
const requestRead = async (ws: string, request: string) =>
  (
    (await (
      await fx.request(`/api/v1/workspaces/${ws}/approval-requests/${request}`, {
        headers: { cookie: user("owner").cookie },
      })
    ).json()) as { data: { stale: boolean } }
  ).data;

describe("the approval facts of a review card", () => {
  it.each([
    [false, 1],
    [true, 2],
  ])(
    "an In review card carries step, step count and stale (stale fingerprint: %s, step %i)",
    async (stale, at) => {
      const h = await home();
      const planted = await plant(
        h,
        waiting(h, "open", { steps: 2, currentStep: at, staleFingerprint: stale }),
      );
      const card = await cardOf(user("viewer"), h, "in_review", planted);
      const read = await requestRead(h.ws, planted.request as string);
      expect(read.stale).toBe(stale);
      expect(card?.approval).toMatchObject({ step: at, step_count: 2, stale });
    },
  );
});

describe("who is offered the move while a request holds the post", () => {
  it.each([
    ["editor", "the requester", true],
    ["admin", "an Admin", true],
    ["owner", "an Owner", true],
    ["other_editor", "an Editor who is not the requester", false],
  ])("on the board, %s (%s) is offered the move: %s", async (seat, _who, may) => {
    const h = await home();
    const planted = await plant(h, waiting(h, "open"));
    const card = await cardOf(user(seat), h, "in_review", planted);
    expect([card?.moves.length, card?.move_reason]).toEqual(may ? [1, null] : [0, "not_requester"]);
  });

  it("a scheduled post with a waiting target reads its request facts and keeps the move from another Editor", async () => {
    const h = await home();
    const [first, second] = h.channels as [string, string];
    const planted = await plant(h, {
      status: "scheduled",
      targets: [scheduled(first), { channel: second, scheduleState: "needs_approval" }],
      review: waiting(h, "open").review,
    });
    const own = await cardOf(user("editor"), h, "scheduled", planted);
    const other = await cardOf(user("other_editor"), h, "scheduled", planted);
    expect([own?.approval?.request_id, own?.moves.length, other?.moves.length]).toEqual([
      planted.request,
      1,
      0,
    ]);
  });

  it("the post detail and the calendar list no unschedule to an Editor who did not ask", async () => {
    const h = await home();
    const planted = await plant(h, waiting(h, "open"));
    const detail = await fx.request(`/api/v1/workspaces/${h.ws}/posts/${planted.post}`, {
      headers: { cookie: user("other_editor").cookie },
    });
    const targets = ((await detail.json()) as { data: { targets: { actions: string[] }[] } }).data.targets;
    const from = encodeURIComponent(new Date(Date.now() - 86_400_000).toISOString());
    const to = encodeURIComponent(new Date(Date.now() + 7 * 86_400_000).toISOString());
    const calendar = await fx.request(`/api/v1/workspaces/${h.ws}/calendar?from=${from}&to=${to}`, {
      headers: { cookie: user("other_editor").cookie },
    });
    const items = ((await calendar.json()) as { data: { items: { actions: string[] }[] } }).data.items;
    expect([targets.length, items.length]).toEqual([1, 1]);
    expect(
      [...targets, ...items].flatMap((one) => one.actions.filter((name) => name === "unschedule")),
    ).toEqual([]);
  });
});

describe("an error while reading a request", () => {
  it("fails the read of the column instead of answering the card without its facts", async () => {
    const h = await home();
    await plant(h, waiting(h, "open", { brokenPlan: true }));
    const answer = await board(user("owner"), h.ws, "column=in_review");
    expect(answer.status).toBe(500);
  });
});

describe("who is offered Withdraw", () => {
  it.each([
    ["editor", "the requester", true],
    ["admin", "an Admin", true],
    ["owner", "an Owner", true],
    ["other_editor", "an Editor who is not the requester", false],
    ["viewer", "a Viewer", false],
  ])("Withdraw is offered to %s (%s): %s", async (seat, _who, may) => {
    const h = await home();
    const planted = await plant(h, waiting(h, "changes_requested"));
    const card = await cardOf(user(seat), h, "changes_requested", planted);
    expect([card?.approval?.can_withdraw, card?.approval?.request_id]).toEqual([may, planted.request]);
  });

  it("an In review card whose request was withdrawn offers no Withdraw and the moves its targets allow", async () => {
    const h = await home();
    const planted = await plant(h, waiting(h, "withdrawn"));
    const card = await cardOf(user("editor"), h, "in_review", planted);
    expect([card?.approval?.can_withdraw ?? false, card?.moves]).toEqual([
      false,
      [{ column: "draft", variant_ids: planted.variants }],
    ]);
  });
});

describe("what a card carries", () => {
  const CARD = [
    "approval_covers",
    "author_kind",
    "excerpt",
    "id",
    "labels",
    "move_reason",
    "moves",
    "published_count",
    "status",
    "target_count",
    "targets",
    "updated_at",
  ];
  const TARGET = [
    "actions",
    "channel_id",
    "due_at",
    "due_tz",
    "hold_reason",
    "local_due",
    "locale",
    "operation_state",
    "published_at",
    "schedule_state",
    "variant_id",
  ];
  const APPROVAL = ["can_withdraw", "kind", "request_id", "stale", "step", "step_count"];

  it.each([
    ["draft", "draft", undefined, CARD],
    ["in_review", "open", "needs_approval", [...CARD, "approval"]],
    ["changes_requested", "changes_requested", "needs_approval", [...CARD, "approval"]],
  ])("a card exposes only its allowlisted fields (%s)", async (column, state, scheduleState, keys) => {
    const h = await home();
    const planted = await plant(h, {
      status: column,
      targets: [{ channel: h.channels[0] as string, ...(scheduleState ? { scheduleState } : {}) }],
      ...(scheduleState ? { review: waiting(h, state).review } : {}),
    });
    const answer = await board(user("editor"), h.ws, `column=${column}&limit=100`);
    expect(answer.status).toBe(200);
    const body = (await answer.json()) as { data: Record<string, unknown>[] };
    const card = body.data.find((row) => row.id === planted.post) as Record<string, unknown>;
    const target = (card.targets as Record<string, unknown>[])[0] as Record<string, unknown>;
    expect([
      Object.keys(card).sort(),
      Object.keys(target).sort(),
      scheduleState ? Object.keys(card.approval as object).sort() : [],
    ]).toEqual([[...keys].sort(), TARGET, scheduleState ? APPROVAL : []]);
  });
});

describe("the review columns of a workspace", () => {
  it("the page says whether an approval policy covers the workspace, to a viewer too", async () => {
    const h = await home();
    const before = await page(user("viewer"), h.ws, "column=draft");
    await plant(h, waiting(h, "open"));
    const after = await page(user("viewer"), h.ws, "column=draft");
    expect([before.meta.approval_policy, after.meta.approval_policy]).toEqual([false, true]);
  });
});
