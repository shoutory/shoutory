import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  cookieNamed,
  DEVICE_COOKIE,
  grantRow,
  ipBucket,
  loadPage,
  newToken,
  OPEN,
  outboxFor,
  type PortalWorld,
  plantPortal,
  postNewLink,
  postOpen,
  probeState,
} from "../support/portal.js";
import { recordStatements } from "../support/statements.js";
import { addWorkspaceMember, seedOrganization, signedUser } from "../support/tenancy.js";
import { type Fixture, freshPeer, startFixture, tokenOf } from "./auth/harness.js";

let fx: Fixture;
let org: string;
let owner: string;
let cookie: string;
beforeAll(async () => {
  fx = await startFixture();
  const founder = await signedUser(fx, "portal-link");
  owner = founder.id;
  cookie = founder.cookie;
  org = await seedOrganization(fx, founder.id);
});
afterAll(() => fx.close());

const plant = (options: Parameters<typeof plantPortal>[3] = {}): Promise<PortalWorld> =>
  plantPortal(fx, org, owner, options);
const wait = () => new Promise((resolve) => setTimeout(resolve, 50));

const BRANCHES = [
  ["an expired link", "expired", true],
  ["a consumed link", "consumed", true],
  ["a link that is still live and unopened", "live", false],
  ["a revoked link", "revoked", false],
  ["an unknown link", "unknown", false],
] as const;

interface Seen {
  readonly status: number;
  readonly body: unknown;
  readonly statements: string[];
  readonly enqueued: number;
}

// One new-link request, with the statements the pools saw; the two statements that queue a mail are counted apart.
async function askNewLink(token: string): Promise<Seen> {
  const recorder = recordStatements([fx.db.pool("app"), fx.db.pool("auth")]);
  const { response, body } = await postNewLink(fx, token);
  recorder.stop();
  await wait();
  const enqueue = recorder.texts.filter((text) => /email_outbox_enqueue|uuidv7\(\)/.test(text));
  const flat = (text: string) => text.replaceAll(/\s+/g, " ");
  return {
    status: response.status,
    body,
    statements: recorder.texts.filter((text) => !enqueue.includes(text)).map(flat),
    enqueued: enqueue.length,
  };
}

async function expectMailOnlyToContact(world: PortalWorld, mails: boolean): Promise<void> {
  const sent = await outboxFor(fx, world.email);
  expect(sent.map((row) => row.template)).toEqual(mails ? ["portal_review"] : []);
  if (!mails) return;
  const [mail] = await fx.mails(world.email);
  expect(mail?.recipient).toBe(world.email);
  expect(tokenOf(mail)).not.toBe(world.token);
  expect((await grantRow(fx, world.grant)).revoked_at).not.toBeNull();
}

describe("a contact who was turned off", () => {
  it("holds a dead link, and asking for a new one answers as for anybody and writes nothing", async () => {
    const world = await plant();
    await addWorkspaceMember(fx, world.ws, owner, "owner");
    const off = await fx.request(`/api/v1/workspaces/${world.ws}/portal/contacts/${world.contact}/disable`, {
      method: "POST",
      headers: { cookie },
    });
    expect(off.status).toBe(200);
    expect((await postOpen(fx, world.token, { peer: freshPeer() })).body.data?.state).toBe("dead");
    const unknown = await askNewLink(newToken());
    const asked = await askNewLink(world.token);
    expect([asked.status, asked.body, asked.enqueued]).toEqual([unknown.status, unknown.body, 0]);
    expect(asked.statements).toEqual(unknown.statements);
    expect(await outboxFor(fx, world.email)).toEqual([]);
    const grants = "SELECT count(*)::int AS n FROM app.portal_grants WHERE portal_contact_id = $1";
    const found = await fx.admin(async (client) => (await client.query(grants, [world.contact])).rows);
    expect(found).toEqual([{ n: 1 }]);
  });
});

describe("the email me a new link form", () => {
  it("equal status, body and statement count for every branch; mail only to the contact's own address; revoked and unknown send nothing", async () => {
    const seen: Seen[] = [];
    for (const [label, state, mails] of BRANCHES) {
      const world = state === "unknown" ? undefined : await plant({ state });
      seen.push(await askNewLink(world?.token ?? newToken()));
      expect(seen.at(-1)?.enqueued, label).toBe(mails ? 2 : 0);
      if (world) await expectMailOnlyToContact(world, mails);
    }
    for (const answer of seen) {
      expect([answer.status, answer.body]).toEqual([200, { data: { state: "sent" } }]);
      expect(answer.statements).toEqual(seen[0]?.statements);
    }
  });

  it("a link whose open allowance is drained still gets the same answer and the mail as a fresh one", async () => {
    const fresh = await plant({ state: "expired" });
    const locked = await plant({ state: "expired" });
    for (let i = 0; i < 5; i++) await postOpen(fx, locked.token);
    expect((await postOpen(fx, locked.token)).response.status).toBe(429);
    const before = await askNewLink(fresh.token);
    const after = await askNewLink(locked.token);
    expect([after.status, after.body, after.enqueued]).toEqual([before.status, before.body, 2]);
    expect(after.statements).toEqual(before.statements);
    const templates = (await outboxFor(fx, locked.email)).map((row) => row.template).sort();
    expect(templates).toEqual(["portal_link_locked", "portal_review"]);
    expect((await grantRow(fx, locked.grant)).revoked_at).not.toBeNull();
  });

  it("a new link ends the older session: the device cookie of the consumed grant stops reading", async () => {
    const world = await plant({ state: "consumed" });
    expect(await probeState(fx, world.device)).toBe("ready");
    await postNewLink(fx, world.token);
    expect(await probeState(fx, world.device)).toBe("none");
    const [mail] = await fx.mails(world.email);
    const reopened = await postOpen(fx, tokenOf(mail));
    expect(reopened.body.data?.state).toBe("opened");
  });

  it("the mail follows the contact's language: ar when the locale starts with ar, otherwise en", async () => {
    const arabic = await plant({ state: "expired", locale: "ar-EG" });
    const other = await plant({ state: "expired", locale: "fr" });
    await postNewLink(fx, arabic.token);
    await postNewLink(fx, other.token);
    expect((await outboxFor(fx, arabic.email)).map((row) => row.locale)).toEqual(["ar"]);
    expect((await outboxFor(fx, other.email)).map((row) => row.locale)).toEqual(["en"]);
  });
});

// Each case sends dozens of requests, each with its own page load.
describe("throttles and the lockout notice", { timeout: 60_000 }, () => {
  it("open and new-link guesses are throttled per IP and per link; success refunds the IP token", async () => {
    const peer = freshPeer();
    const answers: number[] = [];
    for (let i = 0; i < 11; i++) answers.push((await postOpen(fx, newToken(), { peer })).response.status);
    expect(answers.slice(0, 10)).toEqual(Array(10).fill(200));
    const refused = (await postOpen(fx, newToken(), { peer })).response;
    expect(answers[10]).toBe(429);
    expect(Number(refused.headers.get("retry-after"))).toBeGreaterThan(0);
    const refunded = freshPeer();
    for (let i = 0; i < 12; i++) {
      const world = await plant();
      expect((await postOpen(fx, world.token, { peer: refunded })).body.data?.state).toBe("opened");
    }
    expect(await ipBucket(fx, refunded)).toBeGreaterThan(9);
    const link = await plant({ state: "consumed" });
    const results: number[] = [];
    for (let i = 0; i < 6; i++) results.push((await postOpen(fx, link.token)).response.status);
    expect(results).toEqual([200, 200, 200, 200, 200, 429]);
    const lockedNewLink = await postNewLink(fx, link.token);
    expect(lockedNewLink.response.status).toBe(200);
    const guessed = await plant({ state: "expired" });
    const sends: number[] = [];
    for (let i = 0; i < 4; i++) sends.push((await postNewLink(fx, guessed.token)).response.status);
    expect(sends).toEqual([200, 200, 200, 429]);
  });

  it("the lock refuses open and new-link POSTs only and never ends an established session; one link-free notice per link per day", async () => {
    const world = await plant({ state: "consumed" });
    for (let i = 0; i < 5; i++) await postOpen(fx, world.token);
    await wait();
    const locked = await postOpen(fx, world.token);
    expect(locked.response.status).toBe(429);
    for (let i = 0; i < 3; i++) await postOpen(fx, world.token);
    await wait();
    const notices = (await outboxFor(fx, world.email)).filter((row) => row.template === "portal_link_locked");
    expect(notices).toHaveLength(1);
    expect(notices[0]?.link_free).toBe(true);
    expect(JSON.stringify(notices[0])).not.toContain(world.token);
    expect(await probeState(fx, world.device)).toBe("ready");
    expect((await grantRow(fx, world.grant)).revoked_at).toBeNull();
  });
});

describe("a consumed or revoked link and its lock", { timeout: 60_000 }, () => {
  it("with no mail a locked link queues no notice", async () => {
    const world = await plant({ state: "consumed" });
    const bare = fx.appNoMail();
    for (let i = 0; i < 6; i++) {
      const page = await loadPage(fx);
      const headers = { cookie: page.cookie };
      await fx.request(
        OPEN,
        { headers, body: { token: world.token, nonce: page.nonce, remember: false } },
        bare,
      );
    }
    await wait();
    expect(await outboxFor(fx, world.email)).toEqual([]);
  });

  it("a consumed link posted with its own device cookie answers opened, sets no cookie and charges no link token", async () => {
    const world = await plant({ state: "consumed" });
    for (let i = 0; i < 8; i++) {
      const again = await postOpen(fx, world.token, { device: world.device });
      expect(again.body.data?.state).toBe("opened");
      expect(cookieNamed(again.response, DEVICE_COOKIE)).toBeUndefined();
    }
    expect((await postOpen(fx, world.token)).body.data?.state).toBe("consumed");
  });

  it("a revoked link that locks sends its contact no notice, and a known lock is audited once", async () => {
    const revoked = await plant({ state: "revoked" });
    const consumed = await plant({ state: "consumed" });
    for (let i = 0; i < 5; i++) {
      await postOpen(fx, revoked.token);
      await postOpen(fx, consumed.token);
    }
    expect((await postOpen(fx, revoked.token)).response.status).toBe(429);
    await wait();
    const notices = (await outboxFor(fx, revoked.email)).filter(
      (row) => row.template === "portal_link_locked",
    );
    expect(notices).toEqual([]);
    const audited = await fx.admin(
      async (c) =>
        (
          await c.query(
            "SELECT resource_id FROM app.audit_logs WHERE action = 'portal.link_locked' AND resource_id = ANY($1)",
            [[revoked.grant, consumed.grant]],
          )
        ).rows,
    );
    expect(audited.map((row) => row.resource_id).sort()).toEqual([revoked.grant, consumed.grant].sort());
  });
});

describe("reading the page and the session", { timeout: 60_000 }, () => {
  it("the page read and the session probe share a bucket of 120 an hour per address", async () => {
    const peer = freshPeer();
    const statuses: number[] = [];
    for (let i = 0; i < 60; i++) {
      statuses.push((await loadPage(fx, peer)).response.status);
      statuses.push((await fx.request("/api/portal/session", { peer })).status);
    }
    expect(statuses).toEqual(Array(120).fill(200));
    expect((await loadPage(fx, peer)).response.status).toBe(429);
    expect((await fx.request("/api/portal/session", { peer })).status).toBe(429);
    expect((await loadPage(fx, freshPeer())).response.status).toBe(200);
  });
});

describe("the per-IP key", { timeout: 60_000 }, () => {
  it("comes from the peer address: a spoofed X-Forwarded-For from an untrusted peer does not change it", async () => {
    const peer = freshPeer();
    const statuses: number[] = [];
    for (let i = 0; i < 11; i++) {
      const page = await loadPage(fx, peer);
      const answer = await fx.request(OPEN, {
        peer,
        headers: { cookie: page.cookie, "x-forwarded-for": `203.0.113.${i + 1}` },
        body: { token: newToken(), nonce: page.nonce, remember: false },
      });
      statuses.push(answer.status);
    }
    expect(statuses.slice(0, 10)).toEqual(Array(10).fill(200));
    expect(statuses[10]).toBe(429);
    const other = freshPeer();
    const page = await loadPage(fx, other);
    const fresh = await fx.request(OPEN, {
      peer: other,
      headers: { cookie: page.cookie, "x-forwarded-for": peer },
      body: { token: newToken(), nonce: page.nonce, remember: false },
    });
    expect(fresh.status).toBe(200);
    expect(cookieNamed(fresh, DEVICE_COOKIE)).toBeUndefined();
  });
});
