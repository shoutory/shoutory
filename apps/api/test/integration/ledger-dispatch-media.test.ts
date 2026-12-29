import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StorageDriver } from "@shoutory/core/storage";
import type { AdapterContext, CommitInput, ProviderAdapter } from "@shoutory/provider-sdk/adapter";
import { errorResult } from "@shoutory/provider-sdk/result";
import { createFixtureAdapter } from "@shoutory/testkit/fixture-provider/adapter";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { runTurn } from "../../src/jobs/ledger/turn.js";
import { createLogger } from "../../src/logging/logger.js";
import { createFsDriver } from "../../src/storage/fs-driver.js";
import { leaks } from "../support/canary.js";
import {
  admin,
  type Env,
  makeEnv,
  opOf,
  plant,
  queueOf,
  rows,
  sleep,
  useDispatchEnv,
  workerPool,
} from "../support/ledger-dispatch-env.js";
import { type Pin, pinMedia } from "../support/ledger-media.js";

useDispatchEnv();

// The unavailable-kind guard: the worker has no turn for a reply, so it must not run the publish path for it.
describe("a claimed operation that is not a publish, edit or delete (floor)", () => {
  it.each(["reply"])(
    "%s is settled needs_human with effect none and zero provider calls",
    async (kind) => {
      const calls: string[] = [];
      const e = await makeEnv({ before: (route) => void calls.push(route) });
      try {
        const id = await plant(e);
        await admin(async (client) => {
          await client.query("BEGIN");
          await client.query("SET LOCAL session_replication_role = replica");
          await client.query("UPDATE app.operations SET kind = $2 WHERE id = $1", [id, kind]);
          await client.query("COMMIT");
        });
        await e.turn();
        expect(await opOf(id)).toMatchObject({ state: "needs_human", effect: "none" });
        expect(calls).toEqual([]);
      } finally {
        await e.close();
      }
    },
    30_000,
  );
});

let dir: string;
let real: StorageDriver;
const requested: string[] = [];
const lines: string[] = [];
const logger = createLogger({ secrets: [], stream: { write: (line) => void lines.push(line) } });
const storage: StorageDriver = {
  name: "fs",
  put: (...args) => real.put(...args),
  get: (key, range) => {
    requested.push(key);
    return real.get(key, range);
  },
  head: (key) => real.head(key),
  stat: (key) => real.stat(key),
  delete: (key) => real.delete(key),
  list: (...args) => real.list(...args),
  check: () => real.check(),
};

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "shoutory-ledger-media-"));
  real = createFsDriver(dir);
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

type Seen = { served: { text: string; alt: string | null } } | { refused: string };
// Reads every position the way an adapter does and records what it got; the publish then goes on as the fixture's.
function readingAdapter(positions: number, seen: Seen[], base: ProviderAdapter): ProviderAdapter {
  return {
    ...base,
    prepare: async (context: AdapterContext, input: CommitInput) => {
      const reader = context.media;
      if (reader === undefined) throw new Error("the context has no media reader");
      for (let position = 0; position < positions; position++) {
        try {
          const medium = await reader.read(position);
          seen.push({ served: { text: Buffer.from(medium.bytes).toString(), alt: medium.altText } });
        } catch (error) {
          seen.push({ refused: `${String(error)} ${error instanceof Error ? (error.stack ?? "") : ""}` });
        }
      }
      return base.prepare(context, input);
    },
  };
}

const turnWith = (e: Env, closing = new AbortController().signal) => {
  const options = {
    pool: workerPool(),
    logger,
    registry: e.registry,
    adapters: e.adapters,
    fetchFor: e.fetchFor,
    credentials: e.credentials,
    queue: e.queueName,
    owner: "owner-w",
    closing,
    boss: queueOf(),
    storage,
  };
  return runTurn(options);
};

const GOOD: Pin = { stored: "reader-good-bytes-0", alt: "reader good alt 0" };
// [case, the pin at position 1, what position 1 gives]
const PINS: [string, Pin, "served" | "refused"][] = [
  ["a pinned derivative is served with its alt text", { stored: "reader-bytes-1", alt: "alt 1" }, "served"],
  [
    "bytes that changed after the pin are refused",
    { stored: "changed-bytes", pinned: "pinned-bytes" },
    "refused",
  ],
  [
    "a size different from the pinned derivative is refused",
    { stored: "sized-bytes", rowSize: 3 },
    "refused",
  ],
  [
    "a pin without a derivative is refused and the original is never read",
    { stored: "no-derivative", noDerivative: true },
    "refused",
  ],
];
describe("the media reader serves only the held operation's pins (floor)", () => {
  it.each(PINS)(
    "%s",
    async (_name, pin, expected) => {
      const e = await makeEnv();
      const seen: Seen[] = [];
      try {
        e.adapters[e.providerId] = readingAdapter(3, seen, createFixtureAdapter({ baseUrl: e.sim.url }));
        const other = await plant(e);
        await pinMedia(storage, other, [{ stored: "another-operation-bytes-0" }]);
        await rows("UPDATE app.operations SET next_attempt_at = now() + interval '1 day' WHERE id = $1", [
          other,
        ]);
        const id = await plant(e);
        const { originals } = await pinMedia(storage, id, [GOOD, pin]);
        requested.length = 0;
        await turnWith(e);
        // Position 0 is good, position 1 is the case, position 2 is not pinned at all.
        expect(seen[0]).toEqual({ served: { text: GOOD.stored, alt: GOOD.alt } });
        if (expected === "served") expect(seen[1]).toEqual({ served: { text: pin.stored, alt: pin.alt } });
        else expect(seen[1]).toHaveProperty("refused");
        expect(seen[2]).toHaveProperty("refused");
        for (const original of originals) expect(requested).not.toContain(original);
      } finally {
        await e.close();
      }
    },
    30_000,
  );
});

// The file's own facts, which the pipeline stored as the file is shown.
const measure = (operationId: string) =>
  admin(async (client) => {
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    await client.query(
      `UPDATE app.media_assets SET width = 40, height = 20, duration_ms = 5000, codec_facts = '{"animated": true}'
        WHERE id IN (SELECT media_id FROM app.operation_media WHERE operation_id = $1)`,
      [operationId],
    );
    await client.query("COMMIT");
  });

describe("what an adapter is told of a medium", () => {
  it("holds the size of the smaller copy where that is what is pinned", async () => {
    const e = await makeEnv();
    const items: unknown[] = [];
    try {
      const base = createFixtureAdapter({ baseUrl: e.sim.url });
      e.adapters[e.providerId] = {
        ...base,
        prepare: async (context: AdapterContext, input: CommitInput) => {
          items.push(...(context.media?.items ?? []));
          return base.prepare(context, input);
        },
      };
      const id = await plant(e);
      await pinMedia(storage, id, [{ stored: "smaller-copy", profile: "fit-100-10" }]);
      await measure(id);
      await turnWith(e);
      expect(items[0]).toMatchObject({ width: 10, height: 5, size: "smaller-copy".length });
    } finally {
      await e.close();
    }
  }, 30_000);

  it("holds the stored width, height and length of the file", async () => {
    const e = await makeEnv();
    const items: unknown[] = [];
    try {
      const base = createFixtureAdapter({ baseUrl: e.sim.url });
      e.adapters[e.providerId] = {
        ...base,
        prepare: async (context: AdapterContext, input: CommitInput) => {
          items.push(...(context.media?.items ?? []));
          return base.prepare(context, input);
        },
      };
      const id = await plant(e);
      await pinMedia(storage, id, [GOOD]);
      await measure(id);
      await turnWith(e);
      expect(items[0]).toMatchObject({ width: 40, height: 20, durationMs: 5000, animated: true });
    } finally {
      await e.close();
    }
  }, 30_000);
});

describe("a wait that is the post's own (floor)", () => {
  it("a used-up video quota lets a text post of the same channel go out", async () => {
    let spent = false;
    const e = await makeEnv({
      adapter: (base) => ({
        ...base,
        prepare: async (context, input) => {
          if (spent) return base.prepare(context, input);
          spent = true;
          const wait = errorResult({ effect: "none", errorClass: "rate_limited", retryAfterMs: 3_600_000 });
          return { ...wait, postOnlyWait: true };
        },
      }),
    });
    try {
      const waiting = await plant(e);
      await e.turn();
      const [first] = await rows("SELECT channel_id FROM app.operations WHERE id = $1", [waiting]);
      const text = await plant(e, { channel: String(first?.channel_id) });
      await e.turn();
      expect(await opOf(text)).toMatchObject({ state: "published" });
      expect((await opOf(waiting)).state).not.toBe("published");
    } finally {
      await e.close();
    }
  }, 30_000);
  // A wait this short would put any other refused post back in its place in the line.
  it("a short wait that is the post's own leaves it out of the line", async () => {
    const e = await makeEnv({
      adapter: (base) => ({
        ...base,
        prepare: async () => {
          const wait = errorResult({ effect: "none", errorClass: "rate_limited", retryAfterMs: 30_000 });
          return { ...wait, postOnlyWait: true };
        },
      }),
    });
    try {
      const waiting = await plant(e);
      await e.turn();
      expect(await opOf(waiting)).toMatchObject({ state: "retry_wait" });
    } finally {
      await e.close();
    }
  }, 30_000);
});

describe("what an adapter is told of a saved setting", () => {
  it("is told the value the version froze", async () => {
    const e = await makeEnv();
    const sent: CommitInput[] = [];
    try {
      e.adapters[e.providerId] = {
        ...createFixtureAdapter({ baseUrl: e.sim.url }),
        prepare: async () => ({ ok: true, effect: "none", upload: { mediaId: "file-1" } }),
        commit: async (_context: AdapterContext, input: CommitInput) => {
          sent.push(input);
          return { ok: true, effect: "confirmed", externalId: `post-${randomUUID()}` };
        },
      };
      const id = await plant(e);
      await pinMedia(storage, id, [GOOD]);
      await measure(id);
      await admin(async (client) => {
        await client.query("SET session_replication_role = replica");
        await client.query(
          `UPDATE app.post_versions SET snapshot = jsonb_set(snapshot, '{resolved,variants}', jsonb_build_array(
             jsonb_build_object('channel_id', snapshot #> '{draft,variants,0,channel_id}',
               'locale', snapshot #> '{draft,variants,0,locale}', 'settings', $2::jsonb)))
            WHERE id = (SELECT frozen_version_id FROM app.operations WHERE id = $1)`,
          [id, JSON.stringify({ spoiler_text: "warn", sensitive: true })],
        );
      });
      await turnWith(e);
      expect(sent[0]?.settings).toMatchObject({ spoiler_text: "warn", sensitive: true });
    } finally {
      await e.close();
    }
  }, 30_000);
});

describe("what an adapter is told of a link card", () => {
  it("holds the frozen card's words, with its picture as the one medium", async () => {
    const e = await makeEnv();
    const sent: CommitInput[] = [];
    try {
      // The upload and the send are stubbed: the row is about what they are told.
      e.adapters[e.providerId] = {
        ...createFixtureAdapter({ baseUrl: e.sim.url }),
        prepare: async () => ({ ok: true, effect: "none", upload: { mediaId: "thumb-1" } }),
        commit: async (_context: AdapterContext, input: CommitInput) => {
          sent.push(input);
          return { ok: true, effect: "confirmed", externalId: `post-${randomUUID()}` };
        },
      };
      const id = await plant(e);
      await pinMedia(storage, id, [{ stored: "thumb-bytes" }]);
      const card = { uri: "https://a.example/x", title: "A page", description: "" };
      await admin(async (client) => {
        await client.query("SET session_replication_role = replica");
        await client.query(
          `UPDATE app.post_versions SET snapshot = jsonb_set(jsonb_set(snapshot, '{draft,variants,0,media}', '[]'),
             '{draft,variants,0,card}', $2::jsonb)
            WHERE id = (SELECT frozen_version_id FROM app.operations WHERE id = $1)`,
          [id, JSON.stringify({ ...card, image: { media_id: randomUUID(), sha256: "ab".repeat(32) } })],
        );
      });
      await admin((client) =>
        client.query(
          `UPDATE app.media_assets SET width = 40, height = 20
            WHERE id IN (SELECT media_id FROM app.operation_media WHERE operation_id = $1)`,
          [id],
        ),
      );
      await turnWith(e);
      expect(await rows("SELECT state, reason_code FROM app.operations WHERE id = $1", [id])).toEqual([
        { state: "published", reason_code: null },
      ]);
      expect(sent[0]?.card).toEqual(card);
      expect(sent[0]?.mediaIds).toHaveLength(1);
    } finally {
      await e.close();
    }
  }, 30_000);
});

describe("a file the network refuses when the post is sent", () => {
  it.each([
    ["where the answer names the file", { fileRefused: true } as const, "media_rejected"],
    ["where it does not", {}, "send_refused"],
  ])("keeps the reason %s", async (_name, said, reason) => {
    const e = await makeEnv({
      adapter: (base) => ({
        ...base,
        commit: async () => ({ ...errorResult({ effect: "none", errorClass: "permanent" }), ...said }),
      }),
    });
    try {
      const id = await plant(e);
      await e.turn();
      const [row] = await rows("SELECT state, reason_code FROM app.operations WHERE id = $1", [id]);
      expect(row).toEqual({ state: "failed", reason_code: reason });
    } finally {
      await e.close();
    }
  });
});

describe("a file the network refuses before the post is sent", () => {
  it.each([
    ["where the answer names the file", { fileRefused: true } as const, "media_rejected"],
    ["where the refusal is of something else", {}, "send_refused"],
  ])("keeps the reason %s", async (_name, said, reason) => {
    const e = await makeEnv({
      adapter: (base) => ({
        ...base,
        prepare: async () => ({ ...errorResult({ effect: "none", errorClass: "permanent" }), ...said }),
      }),
    });
    try {
      const id = await plant(e);
      await pinMedia(storage, id, [{ stored: "image-bytes-1", mime: "image/png" }]);
      await e.turn();
      const [row] = await rows("SELECT state, reason_code FROM app.operations WHERE id = $1", [id]);
      expect(row).toEqual({ state: "failed", reason_code: reason });
    } finally {
      await e.close();
    }
  });
});

// An adapter whose first upload stays open until the row lets it go, and that counts the sends that are open at once.
function videoEnv(manifest: Record<string, unknown> = {}) {
  const sends = { open: 0, most: 0, made: 0 };
  let release: () => void = () => undefined;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const counted = async <T>(run: () => Promise<T>): Promise<T> => {
    sends.open += 1;
    sends.most = Math.max(sends.most, sends.open);
    try {
      return await run();
    } finally {
      sends.open -= 1;
    }
  };
  const env = makeEnv({
    manifest,
    adapter: (base) => ({
      ...base,
      prepare: () =>
        counted(async () => {
          sends.made += 1;
          if (sends.made === 1) await released;
          return { ok: true, effect: "none", upload: { mediaId: "video-1" } };
        }),
      commit: () =>
        counted(async () => {
          await sleep(200);
          return { ok: true, effect: "confirmed", externalId: `post-${randomUUID()}` };
        }),
    }),
  });
  return { env, sends, release: () => release() };
}

async function plantVideo(e: Env): Promise<string> {
  const id = await plant(e);
  await pinMedia(storage, id, [{ stored: "video-bytes-1", mime: "video/mp4" }]);
  return id;
}
const attemptsOf = async (id: string) =>
  (await rows("SELECT id FROM app.operation_attempts WHERE operation_id = $1", [id])).length;
// Both posts are claimed, and the one that took the file first is in its upload.
async function claimedBoth(ids: readonly string[], sends: { made: number }): Promise<void> {
  await vi.waitFor(
    async () => {
      const states = await Promise.all(ids.map(async (id) => (await opOf(id)).state));
      expect([states, sends.made >= 1]).toEqual([["claimed", "claimed"], true]);
    },
    { timeout: 10_000, interval: 100 },
  );
}
// The post that has no attempt: the one that is not sending.
const waitingOf = async (ids: readonly string[]) => {
  const counts = await Promise.all(ids.map(attemptsOf));
  return ids.filter((_id, at) => counts[at] === 0);
};

describe("one video is sent at a time (floor)", () => {
  it("two video posts do not send at once, and the waiting one has no attempt yet", async () => {
    const { env, sends, release } = videoEnv();
    const e = await env;
    try {
      const ids = [await plantVideo(e), await plantVideo(e)];
      const turns = [turnWith(e), turnWith(e)];
      await claimedBoth(ids, sends);
      await sleep(500);
      expect([sends.made, (await waitingOf(ids)).length]).toEqual([1, 1]);
      release();
      await Promise.all(turns);
      expect(sends.most).toBe(1);
      for (const id of ids) expect(await opOf(id)).toMatchObject({ state: "published" });
    } finally {
      release();
      await e.close();
    }
  }, 30_000);
});

describe("a video send that has to wait is given up (floor)", () => {
  it("a wait as long as one send may take is handed back for 30 seconds", async () => {
    const { env, sends, release } = videoEnv({ uploadTimeoutSeconds: 1 });
    const e = await env;
    try {
      const ids = [await plantVideo(e), await plantVideo(e)];
      const turns = [turnWith(e), turnWith(e)];
      await claimedBoth(ids, sends);
      const first = await Promise.race(turns);
      expect(first).toMatchObject({ kind: "moved", to: "retry_wait" });
      const [waiting] = await waitingOf(ids);
      const [row] = await rows(
        "SELECT state, extract(epoch FROM next_attempt_at - now())::float8 AS wait FROM app.operations WHERE id = $1",
        [waiting],
      );
      expect(row).toMatchObject({ state: "retry_wait" });
      expect(Number(row?.wait)).toBeGreaterThan(20);
      expect(Number(row?.wait)).toBeLessThanOrEqual(30);
      expect(sends.made).toBe(1);
      release();
      await Promise.all(turns);
    } finally {
      release();
      await e.close();
    }
  }, 30_000);

  it("a stop ends the wait at once and nothing is sent for the waiting post", async () => {
    const { env, sends, release } = videoEnv();
    const e = await env;
    const closing = new AbortController();
    try {
      const ids = [await plantVideo(e), await plantVideo(e)];
      const turns = [turnWith(e, closing.signal), turnWith(e, closing.signal)];
      await claimedBoth(ids, sends);
      await sleep(500);
      const [waiting] = await waitingOf(ids);
      closing.abort();
      expect(await Promise.race(turns)).toMatchObject({ kind: "handed_back" });
      expect([(await opOf(String(waiting))).state, sends.made]).toEqual(["pending", 1]);
      release();
      await Promise.all(turns);
    } finally {
      release();
      await e.close();
    }
  }, 30_000);
});

const TOKEN = "ledger-token-canary-1";
const ALT = "ledger alt canary-1 نص بديل";
const BYTES = "ledger-bytes-canary-1";
// [case, what the stored object holds against the pin, the status the provider answers the post with]
const SCENARIOS: [string, string | undefined, number | undefined][] = [
  ["a medium served and the post published", undefined, undefined],
  ["bytes that changed after the pin", "ledger-changed-canary-1", undefined],
  ["the provider refuses the post", undefined, 500],
];
describe("no secret reaches a log, a result or an error (floor)", () => {
  it.each(SCENARIOS)(
    "%s: the token, the alt text and the bytes are in none of them, in any encoding",
    async (_name, changed, status) => {
      const e = await makeEnv();
      const seen: Seen[] = [];
      const before = lines.length;
      try {
        e.adapters[e.providerId] = readingAdapter(1, seen, createFixtureAdapter({ baseUrl: e.sim.url }));
        const id = await plant(e, { token: TOKEN });
        await pinMedia(storage, id, [{ stored: changed ?? BYTES, pinned: BYTES, alt: ALT }]);
        if (status !== undefined) e.sim.arm("commit", { kind: "respond", status });
        const result = await turnWith(e);
        const attempts = await rows(
          `SELECT row_to_json(a)::text AS t FROM app.operation_attempts a WHERE operation_id = $1
           UNION ALL SELECT row_to_json(x)::text FROM app.outbox x WHERE x.payload ->> 'operation_id' = $1::text
           UNION ALL SELECT row_to_json(o)::text FROM app.operations o WHERE o.id = $1`,
          [id],
        );
        const haystack = [
          JSON.stringify(result),
          ...lines.slice(before),
          ...seen.flatMap((one) => ("refused" in one ? [one.refused] : [])),
          ...attempts.map((row) => String(row.t)),
        ];
        expect(seen).toHaveLength(1);
        expect(leaks(haystack.join("\n"), [TOKEN, ALT, BYTES, "ledger-changed-canary-1"])).toEqual([]);
      } finally {
        await e.close();
      }
    },
    30_000,
  );
});
