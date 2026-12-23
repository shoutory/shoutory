import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bearer, errorOf, mintKey, send, startWorld, type World } from "../../support/public-posts-world.js";
import { seedChannel } from "../../support/tenancy.js";

// The channel reads a key makes: one page envelope with a signed cursor, the fields the schema names and nothing else,
// and another workspace's channel is as absent as an unknown one.
let w: World;
let second: string;
beforeAll(async () => {
  w = await startWorld();
  second = await seedChannel(w.fx, w.ws, "connected", "pubapi-c3", "fixture_oauth");
}, 120_000);
afterAll(() => w.fx.close());

const channels = (ws: string, rest = "") => `/api/v1/workspaces/${ws}/channels${rest}`;
const read = async (path: string, key: string) => {
  const answer = await send(w, "GET", path, { headers: bearer(key) });
  const body = (await answer.clone().json()) as { data: { id: string }[]; meta: { next_cursor: string } };
  return { status: answer.status, body };
};

describe("channel reads under a key", () => {
  it("pages with a signed cursor that continues the same list and names only the schema's fields", async () => {
    const { key } = await mintKey(w, ["channels:read"]);
    const first = await read(`${channels(w.ws)}?limit=1`, key);
    expect([first.status, first.body.data.length, typeof first.body.meta.next_cursor]).toEqual([
      200,
      1,
      "string",
    ]);
    const next = await read(`${channels(w.ws)}?limit=1&cursor=${first.body.meta.next_cursor}`, key);
    const ids = [first.body.data[0]?.id, next.body.data[0]?.id];
    expect(new Set(ids).size).toBe(2);
    expect(ids.sort()).toEqual([w.channel, second].sort());
    expect(Object.keys(first.body.data[0] ?? {}).sort()).toEqual(
      [
        "account_kind",
        "actions",
        "avatar",
        "capabilities",
        "capability_epoch",
        "limits",
        "connection_state",
        "disconnected_at",
        "display_name",
        "handle",
        "health",
        "health_checked_at",
        "id",
        "nickname",
        "provider_id",
        "reconnect_deadline",
        "state_reason",
        "token_expires_at",
      ].sort(),
    );
  });
});

describe("what a channel read says about its network", () => {
  it("says in the list and in one channel what its network accepts, and no token", async () => {
    const { key } = await mintKey(w, ["channels:read"]);
    const offered = await send(w, "GET", `/api/v1/workspaces/${w.ws}/providers`, {
      headers: { cookie: w.owner.cookie },
    });
    const all = ((await offered.json()) as { data: Record<string, unknown>[] }).data;
    const network = all.find((provider) => provider.id === "fixture_oauth");
    const listed = (await read(channels(w.ws), key)).body.data.find((row) => row.id === second);
    const one = (await (
      await send(w, "GET", channels(w.ws, `/${second}`), { headers: bearer(key) })
    ).json()) as { data: Record<string, unknown> };
    for (const row of [listed as Record<string, unknown> | undefined, one.data]) {
      expect(row).toMatchObject({ capabilities: network?.capabilities, limits: network?.limits });
      expect(Object.keys(row ?? {}).filter((field) => /token|secret/.test(field))).toEqual([
        "token_expires_at",
      ]);
    }
    expect(network?.capabilities).toBeDefined();
  });
});

describe("what a channel read says about a network this instance no longer has", () => {
  it("shows the channel with no capabilities and no limits", async () => {
    const { key } = await mintKey(w, ["channels:read"]);
    const gone = await seedChannel(w.fx, w.ws, "connected", "pubapi-gone", "provider_taken_out");
    const listed = (await read(channels(w.ws), key)).body.data.find((row) => row.id === gone);
    const one = await send(w, "GET", channels(w.ws, `/${gone}`), { headers: bearer(key) });
    const { data } = (await one.json()) as { data: Record<string, unknown> };
    expect(one.status).toBe(200);
    for (const row of [listed, data]) {
      expect(row).toMatchObject({ id: gone, provider_id: "provider_taken_out" });
      expect(Object.keys(row ?? {}).filter((field) => /capabilities|limits/.test(field))).toEqual([]);
    }
  });
});

describe("channel reads under a key, a cursor that is not ours", () => {
  it("refuses a cursor that was invented and a signed one whose last character was changed", async () => {
    const { key } = await mintKey(w, ["channels:read"]);
    const first = await read(`${channels(w.ws)}?limit=1`, key);
    const cursor = first.body.meta.next_cursor as string;
    const changed = `${cursor.slice(0, -1)}${cursor.endsWith("A") ? "B" : "A"}`;
    const forged = await read(`${channels(w.ws)}?cursor=${randomUUID()}`, key);
    const tampered = await read(`${channels(w.ws)}?cursor=${changed}`, key);
    expect([forged.status, tampered.status]).toEqual([400, 400]);
  });
});

describe("channel rename", () => {
  it("renames a channel for a key holding channels:manage and for a session, and answers a foreign channel with 404", async () => {
    const { key } = await mintKey(w, ["channels:manage"]);
    const patch = (headers: Record<string, string>, channel: string, nickname: string | null) =>
      send(w, "PATCH", channels(w.ws, `/${channel}`), { headers, body: { nickname } });
    const viaKey = await patch(bearer(key), w.channel, "Renamed by key");
    const viaSession = await patch({ cookie: w.owner.cookie }, second, "Renamed by session");
    const foreign = await patch(bearer(key), w.otherChannel, "never");
    expect([viaKey.status, viaSession.status, foreign.status]).toEqual([200, 200, 404]);
    expect(((await viaKey.json()) as { data: { nickname: string } }).data.nickname).toBe("Renamed by key");
    expect(((await viaSession.json()) as { data: { nickname: string } }).data.nickname).toBe(
      "Renamed by session",
    );
  });
});

describe("one channel under a key", () => {
  it("answers one channel, and a foreign or unknown channel with the same 404", async () => {
    const { key } = await mintKey(w, ["channels:read"]);
    expect((await read(channels(w.ws, `/${w.channel}`), key)).status).toBe(200);
    const foreign = await send(w, "GET", channels(w.ws, `/${w.otherChannel}`), { headers: bearer(key) });
    const unknown = await send(w, "GET", channels(w.ws, `/${randomUUID()}`), { headers: bearer(key) });
    expect([foreign.status, unknown.status]).toEqual([404, 404]);
    expect(await errorOf(foreign)).toEqual(await errorOf(unknown));
  });
});
