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
import { versionRead } from "../support/version-read.js";
import { type Fixture, PEPPER, startFixture } from "./auth/harness.js";

// The `q` of the five searched lists, through the real routes as the app role: whose rows a search may return, what a
// search string may contain, and how far one page may run. The Arabic spelling vectors are a separate file.
type User = { id: string; cookie: string };
const manifest = manifestSchema.parse({
  ...fixtureOAuthManifest,
  providerDefault: { max_length: 280, sensitive: false, tag: "x" },
});
let fx: Fixture;
let ws: string;
let other: string;
let channelA: string;
let channelB: string;
let editorA: User;
let ownerB: User;
let outsider: User;
let keyNo = 0;

const base = (workspace: string) => `/api/v1/workspaces/${workspace}`;
const send = async (who: User, method: string, path: string, body?: unknown) =>
  fx.request(path, {
    method,
    headers: {
      cookie: who.cookie,
      "idempotency-key": `search-key-${++keyNo}`,
      ...(await versionRead(fx, path)),
    },
    ...(body === undefined ? {} : { body }),
  });
const draftOf = (channel: string, text: string) => ({
  variants: [
    { channel_id: channel, locale: null, post_type: "text", text, parts: [], settings: {}, media: [] },
  ],
});

interface Kind {
  readonly name: string;
  readonly path: string;
  /** Whether the list pages by a cursor (labels and campaigns answer one page of 100). */
  readonly paged: boolean;
  readonly make: (workspace: string, who: User, channel: string, text: string) => Promise<string>;
}
const created = async (answer: Response): Promise<string> => {
  expect(answer.status).toBe(201);
  return ((await answer.json()) as { data: { id: string } }).data.id;
};
const KINDS: readonly Kind[] = [
  {
    name: "posts",
    path: "posts",
    paged: true,
    make: async (workspace, who, channel, text) =>
      created(await send(who, "POST", `${base(workspace)}/posts`, { draft: draftOf(channel, text) })),
  },
  {
    name: "labels",
    path: "labels",
    paged: false,
    make: async (workspace, who, _channel, text) =>
      created(await send(who, "POST", `${base(workspace)}/labels`, { name: text, colour: "red" })),
  },
  {
    name: "campaigns",
    path: "campaigns",
    paged: false,
    make: async (workspace, who, _channel, text) =>
      created(await send(who, "POST", `${base(workspace)}/campaigns`, { name: text, colour: "teal" })),
  },
  {
    name: "templates",
    path: "templates",
    paged: true,
    make: async (workspace, who, channel, text) =>
      created(
        await send(who, "POST", `${base(workspace)}/templates`, {
          name: text,
          draft: draftOf(channel, "template body"),
        }),
      ),
  },
  {
    name: "ideas",
    path: "ideas",
    paged: true,
    make: async (workspace, who, _channel, text) =>
      created(await send(who, "POST", `${base(workspace)}/ideas`, { title: text, body: "idea body" })),
  },
];

interface Page {
  status: number;
  ids: string[];
  next: string | null;
  code?: string;
}
async function search(who: User, kind: Kind, workspace: string, query: string): Promise<Page> {
  const answer = await send(who, "GET", `${base(workspace)}/${kind.path}?${query}`);
  const body = (await answer.json()) as {
    data?: { id: string }[];
    meta?: { next_cursor: string | null };
    error?: { code: string };
  };
  return {
    status: answer.status,
    ids: (body.data ?? []).map((row) => row.id),
    next: body.meta?.next_cursor ?? null,
    ...(body.error ? { code: body.error.code } : {}),
  };
}
const asQ = (text: string) => `q=${encodeURIComponent(text)}`;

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
  const founder = await signedUser(fx, "search-org");
  ws = await seedWorkspace(fx, await seedOrganization(fx, founder.id));
  editorA = await signedUser(fx, "search-editor");
  await addWorkspaceMember(fx, ws, editorA.id, "editor");
  ownerB = await signedUser(fx, "search-foreign");
  other = await seedWorkspace(fx, await seedOrganization(fx, ownerB.id));
  await addWorkspaceMember(fx, other, ownerB.id, "owner");
  outsider = await signedUser(fx, "search-outsider");
  channelA = await seedChannel(fx, ws, "connected", "search-c1", "fixture_oauth");
  channelB = await seedChannel(fx, other, "connected", "search-c2", "fixture_oauth");
});
afterAll(() => fx.close());

describe("whose rows a search returns", () => {
  const planted: Record<string, { mineA: string; decoyA: string; mineB: string; decoyB: string }> = {};
  beforeAll(async () => {
    for (const kind of KINDS) {
      planted[kind.name] = {
        mineA: await kind.make(ws, editorA, channelA, "isolation needle"),
        decoyA: await kind.make(ws, editorA, channelA, "isolation other"),
        mineB: await kind.make(other, ownerB, channelB, "isolation needle"),
        decoyB: await kind.make(other, ownerB, channelB, "isolation other"),
      };
    }
  });

  it.each(KINDS)(
    "$name: a search from workspace B never returns a row of workspace A, even with the same words",
    async (kind) => {
      const row = planted[kind.name] as NonNullable<(typeof planted)[string]>;
      const inB = await search(ownerB, kind, other, asQ("isolation needle"));
      expect(inB.status).toBe(200);
      expect(inB.ids).toEqual([row.mineB]);
      const inA = await search(editorA, kind, ws, asQ("isolation needle"));
      expect(inA.ids).toEqual([row.mineA]);
    },
  );

  it.each(KINDS)(
    "$name: a person outside the workspace and a member of another workspace get no rows from a search",
    async (kind) => {
      for (const who of [outsider, ownerB]) {
        const refused = await search(who, kind, ws, asQ("isolation needle"));
        expect([403, 404]).toContain(refused.status);
        expect(refused.ids).toEqual([]);
      }
    },
  );
});

describe("what a search string may contain", () => {
  const rows: Record<string, Record<string, string>> = {};
  const WORDS = ["100%", "1000", "a_b", "axb", `it's\\ok`, "plain"] as const;
  beforeAll(async () => {
    for (const kind of KINDS) {
      rows[kind.name] = {};
      for (const word of WORDS) {
        (rows[kind.name] as Record<string, string>)[word] = await kind.make(
          ws,
          editorA,
          channelA,
          `wild ${word}`,
        );
      }
    }
  });

  it.each(KINDS)(
    "$name: q with %, _, a quote and a backslash matches those characters only",
    async (kind) => {
      const mine = rows[kind.name] as Record<string, string>;
      for (const [needle, expected] of [
        ["100%", mine["100%"]],
        ["a_b", mine.a_b],
        [`it's\\ok`, mine[`it's\\ok`]],
      ] as const) {
        const found = await search(editorA, kind, ws, asQ(needle));
        expect(found.status).toBe(200);
        expect(found.ids).toEqual([expected]);
      }
    },
  );

  it.each(KINDS)(
    "$name: a q of only letters that fold to nothing matches nothing and never errors",
    async (kind) => {
      for (const needle of ["ـــ", "ًٌ"]) {
        const found = await search(editorA, kind, ws, asQ(needle));
        expect(found.status).toBe(200);
        expect(found.ids).toEqual([]);
      }
    },
  );

  it.each(KINDS)("$name: q is trimmed and bounded to 1 to 64 printable characters", async (kind) => {
    const refused = [
      ["empty", "q="],
      ["blanks only", asQ("   ")],
      ["65 characters", asQ("x".repeat(65))],
      ["a NUL character", "q=%00"],
      ["a control character", "q=a%07b"],
    ] as const;
    for (const [what, query] of refused) {
      const found = await search(editorA, kind, ws, query);
      expect([what, found.status, found.code]).toEqual([what, 400, "validation_failed"]);
    }
    expect((await search(editorA, kind, ws, asQ("x".repeat(64)))).status).toBe(200);
    const padded = await search(editorA, kind, ws, asQ("  wild plain  "));
    expect(padded.ids).toEqual([(rows[kind.name] as Record<string, string>).plain]);
  });
});

describe("a search that outruns its time bound", () => {
  it("answers 503 unavailable with Retry-After, like any other outage, not a 500", async () => {
    // The table is locked, so the search waits until its five-second statement bound ends it (SQLSTATE 57014).
    const answer = await fx.admin(async (client) => {
      await client.query("BEGIN");
      await client.query("LOCK TABLE app.labels IN ACCESS EXCLUSIVE MODE");
      try {
        return await send(editorA, "GET", `${base(ws)}/labels?${asQ("wild")}`);
      } finally {
        await client.query("ROLLBACK");
      }
    });
    const body = (await answer.json()) as { error: { code: string } };
    expect([answer.status, body.error.code]).toEqual([503, "service_unavailable"]);
    expect(answer.headers.get("retry-after")).not.toBeNull();
  }, 20_000);
});

describe("how far one page runs", () => {
  it.each(KINDS.filter((kind) => kind.paged))(
    "$name: a page never exceeds limit and the cursor continues the same filter",
    async (kind) => {
      const made = [];
      for (const n of [1, 2, 3]) made.push(await kind.make(ws, editorA, channelA, `paging row ${n}`));
      await kind.make(ws, editorA, channelA, "paging decoy");
      const first = await search(editorA, kind, ws, `${asQ("paging row")}&limit=2`);
      expect(first.ids).toHaveLength(2);
      expect(first.next).not.toBeNull();
      const second = await search(editorA, kind, ws, `${asQ("paging row")}&limit=2&cursor=${first.next}`);
      expect([...first.ids, ...second.ids].sort()).toEqual([...made].sort());
    },
  );

  it.each(KINDS.filter((kind) => !kind.paged))("$name: one page holds at most 100 rows", async (kind) => {
    const found = await search(editorA, kind, ws, asQ("wild"));
    expect(found.status).toBe(200);
    expect(found.ids.length).toBeLessThanOrEqual(100);
    expect(found.ids.length).toBeGreaterThan(0);
  });
});

// Each row is one word in the spelling it is stored in and the spelling it is searched by; both directions are rows.
const VECTORS: readonly (readonly [string, string, string])[] = [
  ["alef with hamza above finds the plain alef", "أحمد", "احمد"],
  ["the plain alef finds alef with hamza above", "مكتب احمد", "أحمد"],
  ["alef with hamza below finds the plain alef", "إبراهيم", "ابراهيم"],
  ["the plain alef finds alef with hamza below", "ابتسام", "إبتسام"],
  ["alef with madda finds the plain alef", "آمنة", "امنه"],
  ["alef wasla finds the plain alef", "ٱلكتاب", "الكتاب"],
  ["a decomposed alef with madda finds the plain alef", "آلم", "الم"],
  ["a tatweel in the stored word is ignored", "كـتـاب", "كتاب"],
  ["a tatweel in the query is ignored", "حديقة", "حـديـقة"],
  ["vowel marks in the stored word are ignored", "مُحَمَّد", "محمد"],
  ["vowel marks in the query are ignored", "سعيد", "سَعِيد"],
  ["ta marbuta finds ha", "مدرسة", "مدرسه"],
  ["ha finds ta marbuta", "جامعه", "جامعة"],
  ["alef maqsura finds ya", "على", "علي"],
  ["ya finds alef maqsura", "هدي", "هدى"],
  ["Arabic-Indic digits find Latin digits", "رقم ٣٤٥٦", "3456"],
  ["Latin digits find Arabic-Indic digits", "code 7890", "٧٨٩٠"],
  ["Persian digits find Latin digits", "کد ۱۲۳۴۵", "12345"],
  ["Latin digits find Persian digits", "id 67890", "۶۷۸۹۰"],
  ["Latin case does not matter", "Zebra Crossing", "zEBRA cROSSING"],
];

describe("the spellings of one word", () => {
  const stored: Record<string, Record<string, string>> = {};
  beforeAll(async () => {
    for (const kind of KINDS) {
      stored[kind.name] = {};
      for (const [title, text] of VECTORS) {
        (stored[kind.name] as Record<string, string>)[title] = await kind.make(ws, editorA, channelA, text);
      }
      await kind.make(ws, editorA, channelA, "unrelated words only");
    }
  });

  it.each(
    KINDS.flatMap((kind) =>
      VECTORS.map(([title, , query]) => [`${kind.name}: ${title}`, kind, title, query] as const),
    ),
  )("%s", async (_name, kind, title, query) => {
    const found = await search(editorA, kind, ws, asQ(query));
    expect(found.status).toBe(200);
    expect(found.ids).toContain((stored[kind.name] as Record<string, string>)[title]);
  });
});

describe("the language of a target", () => {
  it("a draft saved with ar and en variants of one channel answers two targets, each with its locale", async () => {
    const variants = ["ar", "en"].map((locale) => ({
      ...draftOf(channelA, `words in ${locale}`).variants[0],
      locale,
    }));
    const made = await send(editorA, "POST", `${base(ws)}/posts`, { draft: { variants } });
    const id = await created(made);
    const detail = (await (await send(editorA, "GET", `${base(ws)}/posts/${id}`)).json()) as {
      data: { targets: { locale: string | null }[] };
    };
    expect(detail.data.targets.map((target) => target.locale).sort()).toEqual(["ar", "en"]);
    const listed = (await (await send(editorA, "GET", `${base(ws)}/posts?limit=100`)).json()) as {
      data: { id: string; targets: { locale: string | null }[] }[];
    };
    const row = listed.data.find((one) => one.id === id);
    expect(row?.targets.map((target) => target.locale).sort()).toEqual(["ar", "en"]);
  });

  it("scheduling the ar and en variants of one channel schedules two targets, each with its own language", async () => {
    const variants = ["ar", "en"].map((locale) => ({
      ...draftOf(channelA, `scheduled in ${locale}`).variants[0],
      locale,
    }));
    const id = await created(await send(editorA, "POST", `${base(ws)}/posts`, { draft: { variants } }));
    const scheduled = await send(editorA, "POST", `${base(ws)}/posts/${id}/schedule`, {
      local_due: "2099-01-01T10:00",
      due_tz: "UTC",
    });
    expect(scheduled.status).toBe(200);
    const detail = (await (await send(editorA, "GET", `${base(ws)}/posts/${id}`)).json()) as {
      data: { targets: { locale: string | null; schedule_state: string }[] };
    };
    expect(detail.data.targets.map((target) => [target.locale, target.schedule_state]).sort()).toEqual([
      ["ar", "scheduled"],
      ["en", "scheduled"],
    ]);
  });
});
