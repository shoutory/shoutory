import { createHash, randomUUID } from "node:crypto";
import type { Client } from "pg";
import { describe, expect, it } from "vitest";
import { plantAgent } from "../support/agent-seed.js";
import { approvalDb } from "../support/approval-db.js";
import {
  freshWorkspace,
  makeAgentPost,
  markAsked,
  markNeedsApproval,
  type PlantPost,
  plantChannel,
  plantPolicy,
  plantPost,
  plantVersion,
  seat,
} from "../support/approval-seed.js";
import { keySeat } from "../support/key-seed.js";
import { U } from "../support/members-seed.js";

const t = approvalDb();

describe("the coverage function", () => {
  const COVERS = "SELECT app.approval_covers($1, $2) AS covered";
  const postOf = (ws: string, origin: string) =>
    t.admin(async (client) => {
      const { post } = await plantPost(client, ws, { state: "draft" });
      await client.query("UPDATE app.posts SET origin = $2 WHERE id = $1", [post, origin]);
      return post;
    });
  const covered = async (ws: string, origin: string) =>
    (await t.exec(seat(U.editor, ws), COVERS, [ws, await postOf(ws, origin)])).rows[0]?.covered;

  it.each([
    { title: "no policy", policy: false, active: true, origins: null, expected: [false, false, false] },
    {
      title: "an inactive policy",
      policy: true,
      active: false,
      origins: null,
      expected: [false, false, false],
    },
    {
      title: "the default covers every origin",
      policy: true,
      active: true,
      origins: null,
      expected: [true, true, true],
    },
    {
      title: "a narrowed list covers only its origins",
      policy: true,
      active: true,
      origins: ["csv"],
      expected: [false, true, false],
    },
  ])(
    "coverage covers ui, csv, rss, recurrence, evergreen by default and honours a narrowed origin list: $title",
    async ({ policy, active, origins, expected }) => {
      const ws = await t.admin(async (client) => {
        const home = await freshWorkspace(client);
        if (policy) await plantPolicy(client, home);
        await markNeedsApproval(client, home, U.editor);
        return home;
      });
      await t.rows(
        "UPDATE app.approval_policies SET active = $2, covered_origins = $3 WHERE workspace_id = $1",
        [ws, active, origins],
      );
      expect([await covered(ws, "ui"), await covered(ws, "csv"), await covered(ws, "evergreen")]).toEqual(
        expected,
      );
    },
  );

  it("refuses a caller who is not in the workspace", async () => {
    const ws = await t.admin((client) => freshWorkspace(client));
    const other = await t.admin((client) => freshWorkspace(client));
    const answer = await t.exec(seat(U.editor, other), COVERS, [ws, await postOf(ws, "ui")]);
    expect(answer.error?.code).toBe("42501");
  });
});

describe("the coverage function for a key of another workspace", () => {
  it("is refused, as a person of another workspace is", async () => {
    const { ws, post, foreign } = await t.admin(async (client) => {
      const home = await freshWorkspace(client);
      const other = await freshWorkspace(client);
      const { key } = await plantAgent(client, { ws: other, createdBy: U.editor });
      const planted = await plantPost(client, home, { state: "draft" });
      return { ws: home, post: planted.post, foreign: keySeat(key, other) };
    });
    const answer = await t.exec(foreign, "SELECT app.approval_covers($1, $2) AS covered", [ws, post]);
    expect(answer.error?.code).toBe("42501");
  });
});

describe("the coverage function by who wrote the post", () => {
  it.each([
    ["a bounded agent's post", "bounded", false],
    ["a supervised agent's post", "supervised", true],
    ["a member's post", null, true],
  ] as const)("under an active policy covers %s: %s", async (_title, mode, expected) => {
    const { ws, post } = await t.admin(async (client) => {
      const home = await freshWorkspace(client);
      await plantPolicy(client, home);
      if (!mode) await markNeedsApproval(client, home, U.editor);
      const author = mode
        ? (await plantAgent(client, { ws: home, createdBy: U.editor, policy: { mode } })).key
        : U.editor;
      const planted = await plantPost(client, home, { state: "draft", author });
      if (mode) {
        await client.query(
          "UPDATE app.posts SET author_kind = 'service', origin_principal = $2 WHERE id = $1",
          [planted.post, author],
        );
      }
      return { ws: home, post: planted.post };
    });
    const asked = await t.exec(seat(U.editor, ws), "SELECT app.approval_covers($1, $2) AS covered", [
      ws,
      post,
    ]);
    expect(asked.rows[0]?.covered).toBe(expected);
  });
});

const COVERED = "SELECT app.approval_covered_posts($1, $2::uuid[]) AS post";

const coveredOf = async (ws: string, posts: string[]): Promise<string[]> => {
  const answer = await t.exec(seat(U.editor, ws), COVERED, [ws, posts]);
  expect(answer.error).toBeUndefined();
  return answer.rows.map((row) => row.post as string).sort();
};

// A draft of its own channel, by the editor unless another author or second writer is named.
const draftOf = async (client: Client, ws: string, o: PlantPost = {}) =>
  (await plantPost(client, ws, { ...o, state: "draft" })).post;

interface Page {
  ask: string[];
  expected: string[];
}

// A post of an unmarked author whose one target is frozen at the version the marked editor saved, while the post's
// present version is by the author again.
async function frozenByMarked(client: Client, ws: string) {
  await plantPolicy(client, ws);
  await markNeedsApproval(client, ws, U.editor);
  const planted = await plantPost(client, ws, { state: "scheduled", author: U.approver, editedBy: U.editor });
  const present = await plantVersion(client, ws, planted.post, 2, U.approver);
  await client.query("UPDATE app.posts SET current_version_id = $2 WHERE id = $1", [planted.post, present]);
  return planted;
}

const PAGES: [string, (client: Client, ws: string) => Promise<Page>][] = [
  [
    "no policy, with a marked author",
    async (client, ws) => {
      await markNeedsApproval(client, ws, U.editor);
      return { ask: [await draftOf(client, ws)], expected: [] };
    },
  ],
  [
    "an active policy and a marked author",
    async (client, ws) => {
      await plantPolicy(client, ws);
      await markNeedsApproval(client, ws, U.editor);
      const post = await draftOf(client, ws);
      return { ask: [post], expected: [post] };
    },
  ],
  [
    "a marked second writer and an unmarked author",
    async (client, ws) => {
      await plantPolicy(client, ws);
      await markNeedsApproval(client, ws, U.editor);
      const post = await draftOf(client, ws, { author: U.approver, editedBy: U.editor });
      const alone = await draftOf(client, ws, { author: U.approver });
      return { ask: [post, alone], expected: [post] };
    },
  ],
  [
    "a target frozen at a version the marked person saved, the present one by another",
    async (client, ws) => {
      const { post } = await frozenByMarked(client, ws);
      return { ask: [post], expected: [post] };
    },
  ],
  [
    "that version once its target is published",
    async (client, ws) => {
      const { post } = await frozenByMarked(client, ws);
      await client.query(
        "UPDATE app.post_variants SET schedule_state = 'settled', published_at = now() WHERE post_id = $1",
        [post],
      );
      return { ask: [post], expected: [] };
    },
  ],
  [
    "a policy limited to one origin",
    async (client, ws) => {
      await plantPolicy(client, ws);
      await markNeedsApproval(client, ws, U.editor);
      await client.query("UPDATE app.approval_policies SET covered_origins = $2 WHERE workspace_id = $1", [
        ws,
        ["csv"],
      ]);
      const [ui, csv] = [await draftOf(client, ws), await draftOf(client, ws)];
      await client.query("UPDATE app.posts SET origin = 'csv' WHERE id = $1", [csv]);
      return { ask: [ui, csv], expected: [csv] };
    },
  ],
  [
    "a supervised agent and no policy",
    async (client, ws) => {
      const { key } = await plantAgent(client, {
        ws,
        createdBy: U.editor,
        policy: { mode: "supervised" },
      });
      const post = await draftOf(client, ws, { author: key });
      await makeAgentPost(client, post, key);
      return { ask: [post, await draftOf(client, ws)], expected: [post] };
    },
  ],
  [
    "a post sent for approval",
    async (client, ws) => {
      await plantPolicy(client, ws);
      const post = await draftOf(client, ws);
      await markAsked(client, post, U.editor);
      return { ask: [post], expected: [post] };
    },
  ],
  [
    "an inactive policy",
    async (client, ws) => {
      await plantPolicy(client, ws);
      await markNeedsApproval(client, ws, U.editor);
      await client.query("UPDATE app.approval_policies SET active = false WHERE workspace_id = $1", [ws]);
      return { ask: [await draftOf(client, ws)], expected: [] };
    },
  ],
  [
    "two posts of one author where one was sent for approval",
    async (client, ws) => {
      await plantPolicy(client, ws);
      const [asked, plain] = [await draftOf(client, ws), await draftOf(client, ws)];
      await markAsked(client, asked, U.editor);
      return { ask: [plain, asked], expected: [asked] };
    },
  ],
];

describe("coverage asked for a page of posts", () => {
  it.each(PAGES)("names the posts that need approval: %s", async (_title, plant) => {
    const { ws, ask, expected } = await t.admin(async (client) => {
      const home = await freshWorkspace(client);
      return { ws: home, ...(await plant(client, home)) };
    });
    expect(await coveredOf(ws, ask)).toEqual([...expected].sort());
  });

  // A covered post of another workspace, so a function that skipped its workspace would name it.
  const coveredElsewhere = () =>
    t.admin(async (client) => {
      const ws = await freshWorkspace(client);
      await plantPolicy(client, ws);
      await markNeedsApproval(client, ws, U.editor);
      return { ws, post: await draftOf(client, ws) };
    });

  it("refuses a caller of another workspace", async () => {
    const theirs = await coveredElsewhere();
    const mine = await coveredElsewhere();
    const answer = await t.exec(seat(U.editor, mine.ws), COVERED, [theirs.ws, [theirs.post]]);
    expect(answer.error?.code).toBe("42501");
  });

  it("never names a post of another workspace given in the list", async () => {
    const theirs = await coveredElsewhere();
    const mine = await coveredElsewhere();
    expect(await coveredOf(mine.ws, [theirs.post, mine.post])).toEqual([mine.post]);
  });

  it.each([
    [1001, undefined],
    [1002, "22023"],
  ])("takes a list of %i posts or refuses it with %s", async (length, code) => {
    const ws = await t.admin((client) => freshWorkspace(client));
    const posts = Array.from({ length }, () => randomUUID());
    const answer = await t.exec(seat(U.editor, ws), COVERED, [ws, posts]);
    expect(answer.error?.code).toBe(code);
  });
});

// The calls of the one rule made by one statement: the counters also hold what the connection ran before, so two looks.
const coverageCalls = (ws: string, posts: string[]) =>
  t.admin(async (client) => {
    const look = async () =>
      Number(
        (
          await client.query(
            `SELECT coalesce(sum(calls), 0) AS calls FROM pg_stat_xact_user_functions
             WHERE schemaname = 'app' AND funcname = 'approval_coverage'`,
          )
        ).rows[0].calls,
      );
    await client.query("BEGIN");
    await client.query("SET LOCAL track_functions = 'all'");
    const before = await look();
    const named = (await client.query(COVERED, [ws, posts])).rowCount;
    const calls = (await look()) - before;
    await client.query("ROLLBACK");
    return { named, calls };
  });

describe("how often the rule is asked for a page", () => {
  const AUTHORS = [U.editor, U.approver];
  const page = (policy: boolean) =>
    t.admin(async (client) => {
      const ws = await freshWorkspace(client);
      if (policy) await plantPolicy(client, ws);
      await markNeedsApproval(client, ws, U.editor);
      const channels = [await plantChannel(client, ws)];
      const posts: string[] = [];
      for (let at = 0; at < 20; at++)
        posts.push(await draftOf(client, ws, { author: AUTHORS[at % 2], channels }));
      return { ws, posts };
    });

  it("asks once for each of the two kinds of post among 20", async () => {
    const { ws, posts } = await page(true);
    const { named, calls } = await coverageCalls(ws, posts);
    expect(named).toBe(10);
    expect(calls).toBeGreaterThanOrEqual(1);
    expect(calls).toBeLessThanOrEqual(2);
  });

  it("asks never where there is no policy and no supervised agent", async () => {
    const { ws, posts } = await page(false);
    expect(await coverageCalls(ws, posts)).toEqual({ named: 0, calls: 0 });
  });
});

// The fixed text the function hashes; a change of it would silently stale every open request.
const expectedOf = (o: { variant: string; channel: string; hash: Buffer; localDue: string; tz: string }) =>
  createHash("sha256")
    .update(
      ["publish", o.variant, o.channel, "", "text", o.hash.toString("hex"), o.localDue, o.tz].join("|"),
      "utf8",
    )
    .digest("hex");

async function scheduledVariant() {
  return t.admin(async (client) => {
    const ws = await freshWorkspace(client);
    const channel = await plantChannel(client, ws);
    const planted = await plantPost(client, ws, { state: "scheduled", channels: [channel] });
    const variant = planted.variants[0] as string;
    const frozen = (
      await client.query("SELECT snapshot_hash FROM app.post_versions WHERE id = $1", [planted.version])
    ).rows[0].snapshot_hash as Buffer;
    const due = (
      await client.query(
        `SELECT to_char(local_due, 'YYYY-MM-DD"T"HH24:MI:SS.US') AS local_due, due_tz
         FROM app.post_variants WHERE id = $1`,
        [variant],
      )
    ).rows[0];
    return { ws, channel, variant, frozen, due, planted };
  });
}

describe("the fingerprint function", () => {
  it("hashes the kind, the target, the frozen snapshot hash and the local time, and nothing from the live draft", async () => {
    const made = await scheduledVariant();
    const fingerprint = async () =>
      (
        await t.rows("SELECT app.approval_fingerprint_for($1, $2, $3, NULL) AS fp", [
          made.ws,
          made.variant,
          "publish",
        ])
      )[0]?.fp;
    const expected = expectedOf({
      variant: made.variant,
      channel: made.channel,
      hash: made.frozen,
      localDue: made.due.local_due,
      tz: made.due.due_tz,
    });
    expect(await fingerprint()).toBe(expected);

    // The text of the draft is Arabic with a zero-width non-joiner and an emoji: it is not an input.
    await t.rows(`UPDATE app.post_variants SET "text" = $2 WHERE id = $1`, [
      made.variant,
      "مرحبا‌بالعالم \u{1F600}",
    ]);
    expect(await fingerprint()).toBe(expected);
    const other = await t.admin((client) => plantVersion(client, made.ws, made.planted.post, 2, U.editor));
    await t.rows("UPDATE app.post_variants SET frozen_version_id = $2 WHERE id = $1", [made.variant, other]);
    expect(await fingerprint()).not.toBe(expected);
  });

  it("answers nothing for a variant with no frozen version", async () => {
    const found = await t.admin(async (client) => {
      const ws = await freshWorkspace(client);
      const planted = await plantPost(client, ws, { state: "draft" });
      return { ws, variant: planted.variants[0] as string };
    });
    const answer = await t.rows("SELECT app.approval_fingerprint_for($1, $2, 'publish', NULL) AS fp", [
      found.ws,
      found.variant,
    ]);
    expect(answer[0]?.fp).toBeNull();
  });
});
