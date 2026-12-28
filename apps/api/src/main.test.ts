import { EnvKeyProvider, type KeyProvider } from "@shoutory/core/keys";
import { assertMigrationsApplied } from "@shoutory/db/startup";
import { closeEgress } from "@shoutory/provider-sdk/egress";
import { createOperatorPolicy } from "@shoutory/provider-sdk/egress/policy";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { type Composition, main } from "./main.js";

// The real functions stay in place; single rows make them fail, and the policy and its closing are counted.
vi.mock("@shoutory/db/startup", async (original) => {
  const actual = await original<typeof import("@shoutory/db/startup")>();
  return { ...actual, assertMigrationsApplied: vi.fn(actual.assertMigrationsApplied) };
});
vi.mock("@shoutory/provider-sdk/egress", async (original) => {
  const actual = await original<typeof import("@shoutory/provider-sdk/egress")>();
  return { ...actual, closeEgress: vi.fn(actual.closeEgress) };
});
vi.mock("@shoutory/provider-sdk/egress/policy", async (original) => {
  const actual = await original<typeof import("@shoutory/provider-sdk/egress/policy")>();
  return { ...actual, createOperatorPolicy: vi.fn(actual.createOperatorPolicy) };
});

const PEPPER = "pepper-for-loader-tests-0123456789ab";
const KEK = Buffer.alloc(32, 7).toString("base64");
const REFUSED = "key service refused the request";

// A port nothing listens on, so a start that goes on to open a database fails at once instead of waiting.
const url = (role: string) => `postgres://shoutory_${role}:${role}-test-secret-1@127.0.0.1:1/shoutory`;

// A complete environment with no key variable: only a loader can supply the ring.
function envFor(role: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    TZ: "UTC",
    SHOUTORY_HMAC_PEPPER: PEPPER,
    SHOUTORY_SESSION_SECRET: "session-for-loader-tests-0123456789a",
    SHOUTORY_SMTP_URL: "smtp://mailer-test:smtp-test-secret-1@mail.invalid:587",
    SHOUTORY_PUBLIC_ORIGIN: "https://app.example.test",
    SHOUTORY_MAIL_FROM: "noreply@mail.example.test",
    SHOUTORY_HOST: "127.0.0.1",
    SHOUTORY_ROLE: role,
    SHOUTORY_DATABASE_URL_APP: url("app"),
    SHOUTORY_DATABASE_URL_WORKER: url("worker"),
    SHOUTORY_DATABASE_URL_AUTH: url("auth"),
    ...extra,
  };
}

function io() {
  const err: string[] = [];
  return { err, io: { stdout: () => undefined, stderr: (line: string) => void err.push(line) } };
}

const spellings = (v: string) => [
  v,
  encodeURIComponent(v),
  Buffer.from(v).toString("hex"),
  Buffer.from(v).toString("base64"),
  JSON.stringify(v).slice(1, -1),
];

const ring = () => new EnvKeyProvider({ SHOUTORY_ACTIVE_KEY_ID: "k1", SHOUTORY_KEK_K1: KEK });
// Names an active key that its own ids do not hold.
const ghostRing: KeyProvider = {
  activeKeyId: () => "ghost-key",
  keyIds: () => ["other-key"],
  has: (id) => id === "other-key",
  getKey: () => Buffer.from(KEK, "base64"),
};
const loading = (keys: KeyProvider) => vi.fn<NonNullable<Composition["keys"]>>(async () => keys);

const refusing = (message: string) =>
  vi.fn<NonNullable<Composition["keys"]>>(async () => {
    throw new Error(message);
  });

describe("a start with a key loader", () => {
  it.each(["api", "worker", "all"])(
    "role %s asks the loader once, with the environment and the one operator policy, and stops when it refuses",
    async (role) => {
      vi.mocked(createOperatorPolicy).mockClear();
      const keys = refusing(REFUSED);
      const sink = io();
      const env = envFor(role);
      expect(await main([], env, sink.io, { routes: () => undefined, keys })).toEqual({ exitCode: 1 });
      expect(keys).toHaveBeenCalledTimes(1);
      const [seen, context] = keys.mock.calls[0] ?? [];
      expect(seen).toBe(env);
      expect(createOperatorPolicy).toHaveBeenCalledTimes(1);
      expect(context?.operator).toBe(vi.mocked(createOperatorPolicy).mock.results[0]?.value);
      expect(sink.err.join("\n")).toContain(REFUSED);
    },
  );

  it("prints the loader's refusal without a registered secret", async () => {
    const sink = io();
    const keys = refusing(`${REFUSED}: ${PEPPER}`);
    expect(await main([], envFor("api"), sink.io, { routes: () => undefined, keys })).toEqual({
      exitCode: 1,
    });
    expect(sink.err.join("\n")).toContain(REFUSED);
    expect(sink.err.join("\n")).not.toContain(PEPPER);
  });

  it("refuses a SHOUTORY_KEK_ variable, names it, prints no value and never asks the loader", async () => {
    const sink = io();
    const keys = refusing(REFUSED);
    const env = envFor("api", { SHOUTORY_ACTIVE_KEY_ID: "k1", SHOUTORY_KEK_K1: KEK });
    expect(await main([], env, sink.io, { routes: () => undefined, keys })).toEqual({ exitCode: 1 });
    expect(keys).not.toHaveBeenCalled();
    expect(sink.err.join("\n")).toContain("SHOUTORY_KEK_K1");
    expect(sink.err.join("\n")).not.toContain(KEK);
  });

  it("refuses a ring whose active key id is not among its key ids, names the id and prints no value", async () => {
    const sink = io();
    const keys = loading(ghostRing);
    expect(await main([], envFor("api"), sink.io, { routes: () => undefined, keys })).toEqual({
      exitCode: 1,
    });
    const printed = sink.err.join("\n");
    expect(printed).toContain("ghost-key");
    expect(printed).not.toContain("ECONNREFUSED");
    expect(printed).not.toContain(KEK);
  });
});

describe("the operator policy of a start", () => {
  beforeEach(() => {
    vi.mocked(createOperatorPolicy).mockClear();
    vi.mocked(closeEgress).mockClear();
  });
  const made = () => vi.mocked(createOperatorPolicy).mock.results.map((result) => result.value);
  const closed = () => vi.mocked(closeEgress).mock.calls.map(([operator]) => operator);

  it.each([
    ["the loader refuses", () => refusing(REFUSED)],
    ["the ring's active key id is missing", () => loading(ghostRing)],
    ["the start fails after the load", () => loading(ring())],
  ])("is closed exactly once when %s", async (_case, makeKeys) => {
    await main([], envFor("api"), io().io, { routes: () => undefined, keys: makeKeys() });
    expect(made()).toHaveLength(1);
    expect(closed()).toEqual(made());
  });

  it("is never created for a start with no loader that fails before it needs one", async () => {
    const env = envFor("api", { SHOUTORY_ACTIVE_KEY_ID: "k1", SHOUTORY_KEK_K1: KEK });
    expect(await main([], env, io().io)).toEqual({ exitCode: 1 });
    expect(made()).toEqual([]);
    expect(closed()).toEqual([]);
  });
});

describe("a failure after the key load", () => {
  it.each(spellings(KEK))("prints no KEK, planted as %s", async (planted) => {
    vi.mocked(assertMigrationsApplied).mockRejectedValueOnce(
      new Error(`migration check failed near ${planted}`),
    );
    const sink = io();
    const started = await main([], envFor("api"), sink.io, {
      routes: () => undefined,
      keys: loading(ring()),
    });
    expect(started).toEqual({ exitCode: 1 });
    const printed = sink.err.join("\n");
    expect(printed).toContain("migration check failed");
    for (const form of spellings(KEK)) expect(printed).not.toContain(form);
  });

  it.each([
    ["api", "SHOUTORY_DATABASE_URL_APP"],
    ["worker", "SHOUTORY_DATABASE_URL_WORKER"],
  ])("role %s connected with the wrong database role names %s", async (role, variable) => {
    vi.mocked(assertMigrationsApplied).mockRejectedValueOnce(
      Object.assign(new Error("permission denied for table schema_migrations"), { code: "42501" }),
    );
    const sink = io();
    const started = await main([], envFor(role), sink.io, {
      routes: () => undefined,
      keys: loading(ring()),
    });
    expect(started).toEqual({ exitCode: 1 });
    expect(sink.err.join("\n")).toContain(
      `${variable} connects with a database role that cannot read the schema; check the role it names`,
    );
  });
});
