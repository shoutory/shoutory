import { EgressError } from "@shoutory/provider-sdk/egress/errors";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { bodyOf, chatEgress, HOSTS, type Kind, ok } from "../support/chat-targets.js";
import { addWorkspaceMember, seedOrganization, seedWorkspace, signedUser } from "../support/tenancy.js";
import { type Fixture, startFixture, WEB } from "./auth/harness.js";

// The hardening of a target address, which the delivery job and the milestone-four webhooks share: a host that is not
// the kind's own and a private address are refused at save in the same words; at delivery a name that now resolves to
// a private address, a redirect, a slow target and an oversized answer each end as a closed cause the screen can word,
// and the request leaves with no redirect following, a 10 second limit and a 64 KiB answer cap.
type User = { id: string; cookie: string };
const egress = chatEgress();
let fx: Fixture;
let ws: string;
let admin: User;
const TARGETS = () => `/api/v1/workspaces/${ws}/notification-targets`;

let counter = 0;
const send = (method: string, path: string, body?: unknown) =>
  fx.app.request(
    path,
    {
      method,
      headers: { ...WEB, cookie: admin.cookie, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    },
    { incoming: { socket: { remoteAddress: `192.0.2.${(++counter % 250) + 1}` } } },
  );
type Refusal = { error?: { code: string; details?: Record<string, unknown> } };
const refusalOf = async (answer: Response) => {
  const { error } = (await answer.json()) as Refusal;
  return [answer.status, error?.code, error?.details?.reason];
};
const targetCount = async () =>
  Number(
    (await fx.admin((client) => client.query("SELECT count(*) AS n FROM app.notification_targets"))).rows[0]
      .n,
  );

beforeAll(async () => {
  fx = await startFixture({ targetFetch: egress.forKind });
  admin = await signedUser(fx, "nth-admin");
  ws = await seedWorkspace(fx, await seedOrganization(fx, admin.id));
  await addWorkspaceMember(fx, ws, admin.id, "admin");
});
afterAll(() => fx.close());
afterEach(async () => {
  egress.reset();
  await fx.admin((client) => client.query("DELETE FROM app.notification_targets"));
});

const REFUSED_WORDS = [422, "unprocessable_content", "address_not_allowed"];
const NOT_ALLOWED: [string, Kind, string][] = [
  ["a host that is not the kind's own", "slack", "https://example.com/services/T0000TEST/B0000TEST/h1"],
  ["a look-alike host", "discord", "https://discord.com.evil.test/api/webhooks/123456789012345678/h2"],
  ["a private address", "slack", "https://10.0.0.5/services/T0000TEST/B0000TEST/h3"],
  ["the metadata address", "discord", "https://169.254.169.254/api/webhooks/123456789012345678/h4"],
  ["a loopback name", "slack", "https://localhost/services/T0000TEST/B0000TEST/h5"],
  ["a plain http address", "slack", "http://hooks.slack.com/services/T0000TEST/B0000TEST/h6"],
  ["a port the kind does not use", "discord", "https://discord.com:8443/api/webhooks/123456789012345678/h7"],
];

describe("what is refused when a target is saved", () => {
  it.each(NOT_ALLOWED)(
    "%s is refused with the one answer for an address that is not allowed",
    async (_name, kind, url) => {
      const answer = await send("POST", TARGETS(), bodyOf(kind, "unused", { url }));
      expect(await refusalOf(answer)).toEqual(REFUSED_WORDS);
      expect(await targetCount()).toBe(0);
      expect(egress.calls).toEqual([]);
    },
  );

  it("a host of the kind with a path of another shape is refused too, and nothing is saved or sent", async () => {
    const answer = await send(
      "POST",
      TARGETS(),
      bodyOf("slack", "x", { url: `https://${HOSTS.slack}/not-a-hook` }),
    );
    expect(answer.status).toBe(422);
    expect(await targetCount()).toBe(0);
    expect(egress.calls).toEqual([]);
  });
});

const NOT_A_BOT: [string, Record<string, unknown>][] = [
  ["a token with no colon", { token: "123456789abcdefghijklmnopqrstuvwxyzABCDEF" }],
  ["a token whose secret is too short", { token: "123456789:short" }],
  ["a token with a character outside the form", { token: "123456789:abcdefghijklmnopqrstuvwxyz/BCDEF" }],
  ["a chat id that is not a number or a name", { chat_id: "not a chat" }],
  ["a chat id with a fraction", { chat_id: "1.5" }],
];

describe("what is refused when a Telegram target is saved", () => {
  it.each(NOT_A_BOT)("%s gets the one answer for an address that is not allowed", async (_name, change) => {
    const answer = await send("POST", TARGETS(), bodyOf("telegram", "unused", change));
    expect(await refusalOf(answer)).toEqual(REFUSED_WORDS);
    expect(await targetCount()).toBe(0);
    expect(egress.calls).toEqual([]);
  });

  it.each([
    ["a negative chat id", { chat_id: "-1001234567890" }],
    ["a positive chat id", { chat_id: "123456789" }],
    ["a channel name", { chat_id: "@team_alerts" }],
  ])("%s is saved", async (_name, change) => {
    const answer = await send("POST", TARGETS(), bodyOf("telegram", "form-check", change));
    expect(answer.status, await answer.clone().text()).toBe(201);
  });
});

const created = async (kind: Kind) => {
  const answer = await send("POST", TARGETS(), bodyOf(kind, `hardening-${kind}-secret`));
  expect(answer.status, await answer.clone().text()).toBe(201);
  return ((await answer.json()) as { data: { id: string } }).data.id;
};
const tested = async (kind: Kind) => {
  const id = await created(kind);
  const answer = await send("POST", `${TARGETS()}/${id}/test`, {});
  return [answer.status, ((await answer.json()) as { data?: { ok: boolean; cause?: string } }).data];
};
const failing = (error: unknown) => () => Promise.reject(error);

const CLOSED_CAUSES: [string, () => Parameters<typeof egress.answer>[0], string][] = [
  [
    "a name that now resolves to a private address",
    () => failing(new EgressError({ class: "blocked_address", host: HOSTS.slack })),
    "blocked_address",
  ],
  [
    "a redirect, which is not followed",
    () => () => ok(302, { location: "https://elsewhere.test/" }),
    "redirect_refused",
  ],
  [
    "a target that does not answer in time",
    () => failing(new EgressError({ class: "timeout", host: HOSTS.slack, effect: "possible" })),
    "timeout",
  ],
  [
    "an answer larger than the cap",
    () => failing(new EgressError({ class: "size_exceeded", host: HOSTS.slack, effect: "possible" })),
    "size_exceeded",
  ],
  ["a 5xx answer", () => () => ok(503), "upstream_error"],
  [
    "a refused connection",
    () => failing(new EgressError({ class: "refused", host: HOSTS.slack })),
    "unreachable",
  ],
  ["a TLS failure", () => failing(new EgressError({ class: "tls", host: HOSTS.slack })), "unreachable"],
];

describe("the published group", () => {
  it("is no group of a team chat: the route and the database both refuse it", async () => {
    const id = await created("slack");
    const body = { kind: "slack", name: "Chat slack", event_groups: ["published"] };
    const answer = await send("PUT", `${TARGETS()}/${id}`, body);
    const direct = fx.admin((client) =>
      client.query("UPDATE app.notification_targets SET event_groups = ARRAY['published']"),
    );
    await expect(direct).rejects.toMatchObject({ code: "23514" });
    expect(answer.status).toBe(400);
  });
});

describe("renaming a target", () => {
  it("is a replacement: a rotate with no address is refused as one that is not allowed, and nothing changes", async () => {
    const id = await created("slack");
    const withoutAddress = { kind: "slack", name: "Renamed", event_groups: ["post_failed"] };
    const answer = await send("PUT", `${TARGETS()}/${id}`, withoutAddress);
    expect(await refusalOf(answer)).toEqual(REFUSED_WORDS);
    const rows = await fx.admin((client) =>
      client.query("SELECT name, generation FROM app.notification_targets"),
    );
    expect(rows.rows).toEqual([{ name: "Chat slack", generation: 1 }]);
  });
});

describe("what a delivery does with an address that was accepted at save", () => {
  it.each(CLOSED_CAUSES)(
    "%s answers a failed test with the closed cause %s and nothing else",
    async (_name, reply, cause) => {
      egress.answer(reply());
      expect(await tested("slack")).toEqual([200, { ok: false, cause }]);
    },
  );

  it.each(["slack", "discord", "telegram"] as const)(
    "%s: the request leaves through the client of its kind, with no redirect following, a 10 second limit and a 64 KiB cap",
    async (kind) => {
      expect(await tested(kind)).toEqual([200, { ok: true }]);
      const [sent] = egress.calls;
      expect(egress.calls).toHaveLength(1);
      expect(sent).toMatchObject({
        kind,
        method: "POST",
        followRedirects: false,
        timeoutMs: 10_000,
        maxBytes: 65_536,
      });
      expect(new URL(sent?.url ?? "").hostname).toBe(HOSTS[kind]);
    },
  );
});
