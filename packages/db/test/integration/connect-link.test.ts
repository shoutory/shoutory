import { randomBytes, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { TenantCtx } from "../../src/context/with-tenant.js";
import { approvalDb, FACTS, LEDGER, IP as MEMBER_IP } from "../support/approval-db.js";
import { freshWorkspace, plantPost, seat } from "../support/approval-seed.js";
import {
  connectCtx,
  plantConnected,
  plantConnectLink,
  plantDevice,
  sealed,
} from "../support/connect-seed.js";
import { U } from "../support/members-seed.js";
import { type LinkKind, plantContact, plantGrant, portalExec } from "../support/portal-seed.js";
import { digest, plantShareLink } from "../support/share-seed.js";

// The definers a connect link's session calls: it begins one flow, takes its state back on the same device, and
// stores one channel waiting for a member. Nothing else of the member connect path is open to it.
const t = approvalDb();
const IP = Buffer.alloc(32, 9);

interface Target {
  ws: string;
  link: string;
  device: Buffer;
}
const call = (name: string, params: unknown[]) =>
  `SELECT * FROM app.${name}(${params.map((_, at) => `$${at + 1}`).join(", ")})`;
const run = (w: Target, name: string, params: unknown[], kind: LinkKind = "connect") =>
  portalExec(t.pool("app"), connectCtx(w.ws, w.link), kind, call(name, params), params);

const beginArgs = (w: Target, state: string, device = w.device) => [
  w.ws,
  randomUUID(),
  device,
  digest(state),
  ...sealed(),
  null,
];
const takeArgs = (
  w: Target,
  state: string,
  o: { device?: Buffer; provider?: string; request?: string } = {},
) => [
  w.ws,
  o.device ?? w.device,
  digest(state),
  o.provider ?? "fixture_oauth",
  null,
  o.request ?? "req-take",
  IP,
];
const channelArgs = (w: Target, account: string, request = "req-channel") => [
  w.ws,
  "fixture_oauth",
  "profile",
  account,
  null,
  "Client account",
  null,
  null,
  request,
  IP,
];
const storeArgs = (w: Target, channel: string, generation: number, request = "req-store") => [
  w.ws,
  channel,
  generation,
  ...sealed(),
  new Date(Date.now() + 3_600_000),
  null,
  "digest-link",
  request,
  IP,
];

async function world(o: Parameters<typeof plantConnectLink>[2] = {}) {
  return t.admin(async (client) => {
    const ws = await freshWorkspace(client);
    return { ws, ...(await plantConnectLink(client, ws, o)) };
  });
}
const stateOf = async (channel: string) =>
  (await t.rows("SELECT connection_state FROM app.channels WHERE id = $1", [channel]))[0]?.connection_state;
const flowRow = async (state: string) =>
  (
    await t.rows("SELECT consumed_at, share_link_id FROM app.oauth_flows WHERE state_hash = $1", [
      digest(state),
    ])
  )[0];
const memberTake = (ws: string, state: string, request = "req-member-take") =>
  t.exec(seat(U.admin, ws), "SELECT * FROM app.oauth_flow_take($1, $2, $3, $4, $5)", [
    digest(state),
    "fixture_oauth",
    null,
    request,
    MEMBER_IP,
  ]);

describe("who may call the link definers", () => {
  const LINK_CALLS = (w: Target): [string, unknown[]][] => [
    ["connect_link_facts", [w.ws]],
    ["connect_link_salt", [w.ws, randomBytes(32)]],
    ["connect_link_begin", beginArgs(w, "state-principal")],
    ["connect_link_take", takeArgs(w, "state-principal")],
    ["connect_link_channel", channelArgs(w, "acct-principal")],
    ["connect_link_store", storeArgs(w, randomUUID(), 0)],
  ];

  it("a calendar, preview or review session cannot call connect_link_begin, connect_link_take, connect_link_channel or connect_link_store", async () => {
    const mine = await world();
    const ok = await run(mine, "connect_link_facts", [mine.ws]);
    expect([ok.error, ok.rows[0]?.provider_id]).toEqual([undefined, "fixture_oauth"]);
    const others = await t.admin(async (client) => {
      const ws = await freshWorkspace(client);
      const own = () => digest(`device-${randomUUID()}`);
      const [one, two, three] = [own(), own(), own()] as [Buffer, Buffer, Buffer];
      const calendar = await plantShareLink(client, ws, "calendar", { device: one });
      const preview = await plantShareLink(client, ws, "preview", { device: two });
      const grant = await plantGrant(client, ws, await plantContact(client, ws), { device: three });
      return [
        { kind: "calendar" as const, w: { ws, link: calendar.link, device: one } },
        { kind: "preview" as const, w: { ws, link: preview.link, device: two } },
        { kind: "review" as const, w: { ws, link: grant.grant, device: three } },
      ];
    });
    const codes = await Promise.all(
      others.flatMap(({ kind, w }) =>
        LINK_CALLS(w).map(
          async ([name, params]) => `${kind} ${name}: ${(await run(w, name, params, kind)).error?.code}`,
        ),
      ),
    );
    expect(codes).toEqual(
      others.flatMap(({ kind }) => LINK_CALLS(mine).map(([name]) => `${kind} ${name}: 42501`)),
    );
  });
});

describe("the member definers stay closed to a link session", () => {
  it("a connect session cannot call credential_open, channel_connect, credential_put or any member definer", async () => {
    const w = await world();
    const live = await run(w, "connect_link_facts", [w.ws]);
    expect(live.error).toBeUndefined();
    const channel = randomUUID();
    const member: [string, unknown[]][] = [
      ["credential_open", [w.ws, channel]],
      [
        "channel_connect",
        [w.ws, "fixture_oauth", "profile", randomUUID(), null, "Account", null, null, null, "req-c", null],
      ],
      [
        "credential_put",
        [
          w.ws,
          channel,
          0,
          ...sealed(),
          new Date(Date.now() + 3_600_000),
          null,
          "digest-9",
          "digest-a",
          "v1",
          null,
          "{}",
          "{}",
          "req-p",
          null,
        ],
      ],
      ["credential_refresh_begin", [w.ws, channel, "worker-1", 60]],
      ["channel_disable", [w.ws, channel, "req-d", null]],
      ["confirm_linked_channel", [w.ws, channel, "req-confirm", IP]],
    ];
    const answers = await Promise.all(
      member.map(async ([name, params]) => (await run(w, name, params)).error?.code),
    );
    expect(answers).toEqual(Array(member.length).fill("42501"));
  });
});

const STATE = () => `state-${randomUUID()}`;
// Another device that has the link open: its own session, as a second open leaves it.
const secondDevice = async (w: Target) => {
  const device = digest(`second-device-${randomUUID()}`);
  await t.admin((client) => plantDevice(client, w.ws, w.link, device));
  return device;
};

describe("link flow state is refused as absent, expired, reused, other link, revoked-after-start, or started on another device of the same link", () => {
  it.each([
    ["its own device and link", "ok"],
    ["a state nobody started", "unknown_state"],
    ["a state past its ten minutes", "expired"],
    ["a state already taken", "consumed"],
    ["a state started on another link", "wrong_link"],
  ])("answers %s with %s", async (name, outcome) => {
    const w = await world();
    const state = STATE();
    const started = await run(w, "connect_link_begin", beginArgs(w, state));
    expect(started.error).toBeUndefined();
    const other = await world();
    const attempt = {
      "its own device and link": () => run(w, "connect_link_take", takeArgs(w, state)),
      "a state nobody started": () => run(w, "connect_link_take", takeArgs(w, STATE())),
      "a state past its ten minutes": async () => {
        await t.rows(
          "UPDATE app.oauth_flows SET expires_at = now() - interval '1 second' WHERE state_hash = $1",
          [digest(state)],
        );
        return run(w, "connect_link_take", takeArgs(w, state));
      },
      "a state already taken": async () => {
        await run(w, "connect_link_take", takeArgs(w, state));
        return run(w, "connect_link_take", takeArgs(w, state));
      },
      "a state started on another link": () => run(other, "connect_link_take", takeArgs(other, state)),
    }[name as string] as () => ReturnType<typeof run>;
    const answer = await attempt();
    expect([answer.error, answer.rows[0]?.outcome]).toEqual([undefined, outcome]);
  });

  it("refuses a state whose link was revoked after it started, and takes nothing", async () => {
    const w = await world();
    const state = STATE();
    expect((await run(w, "connect_link_begin", beginArgs(w, state))).error).toBeUndefined();
    await t.rows("UPDATE app.share_links SET revoked_at = now() WHERE id = $1", [w.link]);
    const answer = await run(w, "connect_link_take", takeArgs(w, state));
    expect(answer.error?.code).toBe("42501");
    expect((await flowRow(state))?.consumed_at).toBeNull();
  });
});

describe("the two kinds of flow", () => {
  it("a member callback of a link state is refused at the member definer and leaves the flow unspent", async () => {
    const w = await world();
    const state = STATE();
    expect((await run(w, "connect_link_begin", beginArgs(w, state))).error).toBeUndefined();
    const member = await memberTake(w.ws, state);
    expect([member.error, member.rows[0]?.outcome]).toEqual([undefined, "link_flow"]);
    expect((await flowRow(state))?.consumed_at).toBeNull();
    const own = await run(w, "connect_link_take", takeArgs(w, state));
    expect(own.rows[0]?.outcome).toBe("ok");
  });

  it("answers a member's flow as member_flow on the link path and leaves it unspent", async () => {
    const w = await world();
    const state = STATE();
    await t.rows(
      `INSERT INTO app.oauth_flows (workspace_id, user_id, provider_id, state_hash, format_version, key_id, iv,
         ciphertext, auth_tag, wrap_iv, wrap_tag, wrapped_dek, expires_at)
       SELECT $1, $2, 'fixture_oauth', $3, 1, 'k1', '\\x00'::bytea, '\\x00'::bytea, '\\x00'::bytea, '\\x00'::bytea,
         '\\x00'::bytea, '\\x00'::bytea, now() + interval '10 minutes'`,
      [w.ws, U.admin, digest(state)],
    );
    const answer = await run(w, "connect_link_take", takeArgs(w, state));
    expect([answer.error, answer.rows[0]?.outcome]).toEqual([undefined, "member_flow"]);
    expect(
      (await t.rows("SELECT consumed_at FROM app.oauth_flows WHERE state_hash = $1", [digest(state)]))[0]
        ?.consumed_at,
    ).toBeNull();
  });
});

const connectBy = async (w: Target, account: string) => {
  const made = await run(w, "connect_link_channel", channelArgs(w, account));
  if (made.error) return { error: made.error, channel: undefined, refused: false };
  if (made.rows[0]?.outcome === "refused") return { error: undefined, channel: undefined, refused: true };
  const channel = String(made.rows[0]?.channel_id);
  const stored = await run(
    w,
    "connect_link_store",
    storeArgs(w, channel, Number(made.rows[0]?.next_generation) - 1),
  );
  return { error: stored.error, channel, state: made.rows[0]?.state, refused: false };
};
const generationOf = async (channel: string) =>
  (
    await t.rows(
      "SELECT generation FROM app.channel_credentials WHERE channel_id = $1 AND state = 'active'",
      [channel],
    )
  )[0]?.generation;

describe("a link connect never moves an existing channel out of disabled or disconnected, and never refreshes a member-connected channel with another identity", () => {
  it.each([["disabled"], ["disconnected"]])(
    "never moves a %s channel of the same account: the connect is refused and nothing changes",
    async (state) => {
      const w = await world();
      const channel = await t.admin((client) =>
        plantConnected(client, w.ws, { account: "acct-same", state }),
      );
      const answer = await connectBy(w, "acct-same");
      expect([answer.error, answer.refused]).toEqual([undefined, true]);
      expect([await stateOf(channel), await generationOf(channel)]).toEqual([state, 1]);
    },
  );

  it("never refreshes a member-connected channel with another account: it makes a separate channel", async () => {
    const w = await world();
    const member = await t.admin((client) => plantConnected(client, w.ws, { account: "acct-member" }));
    const answer = await connectBy(w, "acct-other");
    expect(answer.error).toBeUndefined();
    expect(answer.channel).not.toBe(member);
    expect([await stateOf(member), await generationOf(member)]).toEqual(["connected", 1]);
  });
});

describe("a link connect of the same account, or of a new one", () => {
  it.each([
    ["connected", "connected"],
    ["needs_reconnect", "connected"],
    ["revoked_by_provider", "connected"],
  ])("gives a %s channel of the same account the new credentials and leaves it %s", async (state, after) => {
    const w = await world();
    const channel = await t.admin((client) => plantConnected(client, w.ws, { account: "acct-same", state }));
    const answer = await connectBy(w, "acct-same");
    expect([answer.error, answer.channel]).toEqual([undefined, channel]);
    expect([await stateOf(channel), await generationOf(channel)]).toEqual([after, 2]);
    const [renewed] = await t.rows("SELECT link_renewed_at FROM app.channels WHERE id = $1", [channel]);
    expect(renewed?.link_renewed_at).toBeInstanceOf(Date);
  });

  it("a store that names no generation is refused and keeps the credentials", async () => {
    const w = await world();
    const channel = await t.admin((client) => plantConnected(client, w.ws, { account: "acct-none" }));
    await run(w, "connect_link_channel", channelArgs(w, "acct-none"));
    const args: unknown[] = storeArgs(w, channel, 0);
    args[2] = null;
    expect((await run(w, "connect_link_store", args)).error?.code).toBe("SH409");
    expect(await generationOf(channel)).toBe(1);
  });

  it("a link on a pending channel does not confirm it", async () => {
    const w = await world();
    const channel = await t.admin((client) =>
      plantConnected(client, w.ws, { account: "acct-same", state: "pending_confirmation" }),
    );
    const answer = await connectBy(w, "acct-same");
    expect(answer.error).toBeUndefined();
    expect(await stateOf(channel)).toBe("pending_confirmation");
  });

  it("the new channel records connected_via_share_link_id, waits for a member and creates no member row", async () => {
    const w = await world();
    const before = (
      await t.rows("SELECT count(*)::int AS n FROM app.workspace_members WHERE workspace_id = $1", [w.ws])
    )[0]?.n;
    const answer = await connectBy(w, "acct-new");
    expect(answer.error).toBeUndefined();
    const [row] = await t.rows(
      "SELECT connection_state, connected_via_share_link_id FROM app.channels WHERE id = $1",
      [answer.channel],
    );
    expect(row).toEqual({ connection_state: "pending_confirmation", connected_via_share_link_id: w.link });
    const after = (
      await t.rows("SELECT count(*)::int AS n FROM app.workspace_members WHERE workspace_id = $1", [w.ws])
    )[0]?.n;
    expect(after).toBe(before);
  });
});

describe("a connect link that has ended", () => {
  it.each(["revoked", "expired"] as const)(
    "an expired or revoked connect link connects nothing (%s)",
    async (state) => {
      const live = await world();
      expect((await run(live, "connect_link_facts", [live.ws])).error).toBeUndefined();
      const dead = await world({ state });
      const calls: [string, unknown[]][] = [
        ["connect_link_facts", [dead.ws]],
        ["connect_link_salt", [dead.ws, randomBytes(32)]],
        ["connect_link_begin", beginArgs(dead, "state-dead")],
        ["connect_link_take", takeArgs(dead, "state-dead")],
        ["connect_link_channel", channelArgs(dead, "acct-dead")],
        ["connect_link_store", storeArgs(dead, randomUUID(), 0)],
      ];
      const codes = await Promise.all(
        calls.map(async ([name, params]) => (await run(dead, name, params)).error?.code),
      );
      expect(codes).toEqual(Array(calls.length).fill("42501"));
      const written = await t.rows(
        `SELECT (SELECT count(*) FROM app.channels WHERE workspace_id = $1)::int AS channels,
              (SELECT count(*) FROM app.oauth_flows WHERE workspace_id = $1)::int AS flows`,
        [dead.ws],
      );
      expect(written).toEqual([{ channels: 0, flows: 0 }]);
    },
  );
});

describe("a connect link whose maker can no longer manage channels", () => {
  it.each([
    ["removed", "DELETE FROM app.workspace_members WHERE workspace_id = $1 AND user_id = $2"],
    [
      "demoted",
      `UPDATE app.workspace_members SET role_id = (SELECT r.id FROM app.roles AS r
         WHERE r.workspace_id IS NULL AND r.key = 'viewer') WHERE workspace_id = $1 AND user_id = $2`,
    ],
  ])("reads as ended on the page and on start, and begins nothing (maker %s)", async (_name, change) => {
    const w = await world();
    expect((await run(w, "connect_link_facts", [w.ws])).error).toBeUndefined();
    await t.admin((client) => client.query(change, [w.ws, U.admin]));
    const calls: [string, unknown[]][] = [
      ["connect_link_facts", [w.ws]],
      ["connect_link_salt", [w.ws, randomBytes(32)]],
      ["connect_link_begin", beginArgs(w, "state-maker-gone")],
    ];
    const codes = await Promise.all(
      calls.map(async ([name, params]) => (await run(w, name, params)).error?.code),
    );
    expect(codes).toEqual(Array(calls.length).fill("42501"));
    expect(await t.rows("SELECT id FROM app.oauth_flows WHERE workspace_id = $1", [w.ws])).toEqual([]);
  });
});

const admit = () => t.exec(LEDGER, "SELECT * FROM app.admit_due_targets(500, $1::jsonb)", [FACTS], "worker");
const operationsOf = (variant: string) =>
  t.rows("SELECT state, reason_code FROM app.operations WHERE variant_id = $1", [variant]);

describe("a channel waiting for confirmation", () => {
  async function waiting() {
    return t.admin(async (client) => {
      const ws = await freshWorkspace(client);
      const planted = await plantPost(client, ws, { state: "scheduled", dueInSeconds: -60 });
      const channel = planted.channels[0] as string;
      await client.query("UPDATE app.channels SET connection_state = 'pending_confirmation' WHERE id = $1", [
        channel,
      ]);
      return { ws, channel, variant: planted.variants[0] as string };
    });
  }

  it("a channel connected by link stays pending_confirmation and admission refuses to publish through it until a member confirms it", async () => {
    const w = await waiting();
    expect((await admit()).error).toBeUndefined();
    expect(await operationsOf(w.variant)).toEqual([{ state: "blocked_reconnect", reason_code: "pending" }]);
    expect(await stateOf(w.channel)).toBe("pending_confirmation");
  });

  it("a post due while its channel is pending publishes after confirm within the lateness window", async () => {
    const w = await waiting();
    await admit();
    const confirmed = await t.exec(
      seat(U.admin, w.ws),
      call("confirm_linked_channel", [w.ws, w.channel, "req-confirm", IP]),
      [w.ws, w.channel, "req-confirm", IP],
    );
    expect(confirmed.error).toBeUndefined();
    expect(await stateOf(w.channel)).toBe("connected");
    await t.exec(LEDGER, "SELECT app.sweep_blocked_moves() AS n", [], "worker");
    expect(await operationsOf(w.variant)).toEqual([{ state: "pending", reason_code: null }]);
  });

  it("disable of a pending_confirmation channel is refused, not a CHECK violation, and disconnect of it works", async () => {
    const w = await waiting();
    const disabled = await t.exec(seat(U.admin, w.ws), "SELECT app.channel_disable($1, $2, $3, $4)", [
      w.ws,
      w.channel,
      "req-disable",
      IP,
    ]);
    expect(disabled.error?.code).toBe("SH409");
    expect(await stateOf(w.channel)).toBe("pending_confirmation");
    const disconnected = await t.exec(seat(U.admin, w.ws), "SELECT app.channel_disconnect($1, $2, $3, $4)", [
      w.ws,
      w.channel,
      "req-disconnect",
      IP,
    ]);
    expect(disconnected.error).toBeUndefined();
    expect(await stateOf(w.channel)).toBe("disconnected");
  });
});

describe("what a link connect writes to the audit log", () => {
  it("audit rows for success and refusal carry actor kind portal and the link id", async () => {
    const w = await world();
    const state = `state-${randomUUID()}`;
    await run(w, "connect_link_begin", beginArgs(w, state));
    await run(
      w,
      "connect_link_take",
      takeArgs(w, state, { device: digest("another-device"), request: "req-refused" }),
    );
    await run(w, "connect_link_channel", channelArgs(w, "acct-audit", "req-connected"));
    const disabled = await t.admin((client) =>
      plantConnected(client, w.ws, { account: "acct-audit-off", state: "disabled" }),
    );
    const turnedOff = await run(w, "connect_link_channel", channelArgs(w, "acct-audit-off", "req-off"));
    expect([turnedOff.error, turnedOff.rows[0]?.outcome]).toEqual([undefined, "refused"]);
    const rows = await t.rows(
      "SELECT action, actor_kind, actor_ref, request_id, resource_id FROM app.audit_logs WHERE request_id IN ('req-refused', 'req-connected', 'req-off') ORDER BY request_id",
      [],
    );
    expect(rows).toEqual([
      {
        action: "channel.connected",
        actor_kind: "portal",
        actor_ref: w.link,
        request_id: "req-connected",
        resource_id: expect.any(String),
      },
      {
        action: "channel.connect_refused",
        actor_kind: "portal",
        actor_ref: w.link,
        request_id: "req-off",
        resource_id: disabled,
      },
      {
        action: "channel.connect_refused",
        actor_kind: "portal",
        actor_ref: w.link,
        request_id: "req-refused",
        resource_id: expect.any(String),
      },
    ]);
  });
});

const job = (purpose: string): TenantCtx => ({ principalKind: "job", jobPurpose: purpose });
const openOn = (w: Target & { token: Buffer }, device: Buffer, current: Buffer | null = null) =>
  t.exec(job("share_open"), "SELECT * FROM app.share_open($1, $2, $3, $4, $5, $6, $7)", [
    w.token,
    "connect",
    device,
    current,
    "req-open",
    IP,
    false,
  ]);
const started = async (w: Target, state: string, device = w.device) => {
  const answer = await run(w, "connect_link_begin", beginArgs(w, state, device));
  expect(answer.error).toBeUndefined();
};

describe("two devices on one connect link", () => {
  it("two devices connect two accounts through one link, and both channels are pending_confirmation", async () => {
    const w = await world();
    const other = await secondDevice(w);
    const made: (string | undefined)[] = [];
    for (const [device, account] of [
      [w.device, "acct-a"],
      [other, "acct-b"],
    ] as const) {
      const state = STATE();
      await started(w, state, device);
      expect((await run(w, "connect_link_take", takeArgs(w, state, { device }))).rows[0]?.outcome).toBe("ok");
      const connected = await connectBy(w, account);
      expect(connected.error).toBeUndefined();
      made.push(connected.channel);
    }
    const rows = await t.rows(
      "SELECT id, connection_state, connected_via_share_link_id FROM app.channels WHERE workspace_id = $1 ORDER BY provider_account_id",
      [w.ws],
    );
    expect(rows).toEqual(
      made.map((id) => ({
        id,
        connection_state: "pending_confirmation",
        connected_via_share_link_id: w.link,
      })),
    );
  });
});

describe("the sessions a connect link keeps", () => {
  const sessionsOf = async (devices: Buffer[]) =>
    Promise.all(
      devices.map(async (device) => {
        const answer = await t.exec(job("share_context"), "SELECT * FROM app.share_context($1)", [device]);
        return answer.rows.length;
      }),
    );

  it("keeps the newest ten devices: after eleven opens the oldest no longer resolves", async () => {
    const w = await world();
    const devices = Array.from({ length: 11 }, (_, at) => digest(`cap-device-${at}-${randomUUID()}`));
    for (const device of devices) expect((await openOn(w, device)).error).toBeUndefined();
    expect(await sessionsOf(devices)).toEqual([0, ...Array(10).fill(1)]);
    expect(
      await t.rows("SELECT count(*)::int AS n FROM app.share_link_devices WHERE link_id = $1", [w.link]),
    ).toEqual([{ n: 10 }]);
  });

  it("replaces the device row of a browser that opens the link again, with no extra slot and no dead row", async () => {
    const w = await world();
    const fresh = digest(`reopen-${randomUUID()}`);
    expect((await openOn(w, fresh, w.device)).error).toBeUndefined();
    expect(await sessionsOf([w.device, fresh])).toEqual([0, 1]);
    expect(
      await t.rows("SELECT count(*)::int AS n FROM app.share_link_devices WHERE link_id = $1", [w.link]),
    ).toEqual([{ n: 1 }]);
  });
});

describe("the attempts of the devices of one connect link", () => {
  it("a device opening the link leaves the other device's started attempt working", async () => {
    const w = await world();
    const state = STATE();
    await started(w, state);
    const fresh = digest(`opened-later-${randomUUID()}`);
    const opened = await openOn(w, fresh);
    expect([opened.error, opened.rows[0]?.outcome]).toEqual([undefined, "opened"]);
    const sessions = await Promise.all(
      [w.device, fresh].map((device) =>
        t.exec(job("share_context"), "SELECT * FROM app.share_context($1)", [device]),
      ),
    );
    expect(sessions.map((answer) => answer.rows.length)).toEqual([1, 1]);
    const take = await run(w, "connect_link_take", takeArgs(w, state));
    expect([take.error, take.rows[0]?.outcome]).toEqual([undefined, "ok"]);
  });

  it("an attempt started on one device is refused (wrong_device) when its return arrives on the other", async () => {
    const w = await world();
    const other = await secondDevice(w);
    const state = STATE();
    await started(w, state);
    const answer = await run(w, "connect_link_take", takeArgs(w, state, { device: other }));
    expect([answer.error, answer.rows[0]?.outcome]).toEqual([undefined, "wrong_device"]);
  });
});
