import { EnvKeyProvider } from "@shoutory/core/keys";
import { sealedKeyIds } from "@shoutory/db/startup";
import { closeEgress } from "@shoutory/provider-sdk/egress";
import { createOperatorPolicy } from "@shoutory/provider-sdk/egress/policy";
import { describe, expect, it, vi } from "vitest";
import type { Composition } from "../main.js";
import { run } from "./main.js";
import { migrateCommand } from "./migrate.js";

// The real functions stay in place; single rows make them fail, and the policy and its closing are counted.
vi.mock("@shoutory/db/startup", async (original) => {
  const actual = await original<typeof import("@shoutory/db/startup")>();
  return { ...actual, sealedKeyIds: vi.fn(actual.sealedKeyIds) };
});
vi.mock("@shoutory/provider-sdk/egress", async (original) => {
  const actual = await original<typeof import("@shoutory/provider-sdk/egress")>();
  return { ...actual, closeEgress: vi.fn(actual.closeEgress) };
});
vi.mock("@shoutory/provider-sdk/egress/policy", async (original) => {
  const actual = await original<typeof import("@shoutory/provider-sdk/egress/policy")>();
  return { ...actual, createOperatorPolicy: vi.fn(actual.createOperatorPolicy) };
});

// Replaced, so that no row can write into the folder the tests run in.
const init = vi.hoisted(() => vi.fn(async () => 0));
vi.mock("./init.js", () => ({ initCommand: init }));

// The real command stays in place; one row makes it throw so the assertion is on `run`'s own output.
vi.mock("./migrate.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./migrate.js")>();
  return { migrateCommand: vi.fn(actual.migrateCommand) };
});

const CANARY = 'cli-canary"v\\1/a b+c=d';
const spellings = (v: string) => [
  v,
  encodeURIComponent(v),
  Buffer.from(v).toString("hex"),
  Buffer.from(v).toString("base64"),
  JSON.stringify(v).slice(1, -1),
];

function io() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: { stdout: (line: string) => out.push(line), stderr: (line: string) => err.push(line) },
  };
}

describe("shoutory command entry", () => {
  it.each([
    [[]],
    [["nonsense"]],
    [["secrets"]],
    [["secrets", "rotate"]],
    [["migrate", "now"]],
    [["init"]],
    [["init", "a", "b"]],
  ])("an unknown or missing command (%j) writes one usage line and returns 2", async (argv) => {
    const sink = io();
    expect(await run(argv, {}, sink.io)).toBe(2);
    expect(sink.err).toHaveLength(1);
    expect(sink.err[0]).toContain("migrate");
    expect(sink.out).toEqual([]);
  });

  it.each([["secrets check"], ["secrets reseal"]])(
    "%s reaches its command: with no worker URL it reports that variable and fails",
    async (command) => {
      const sink = io();
      expect(await run(command.split(" "), {}, sink.io)).toBe(1);
      expect(sink.err.join("\n")).toContain("SHOUTORY_DATABASE_URL_WORKER");
    },
  );

  it("init reaches its command with the origin and the folder it runs in", async () => {
    const sink = io();
    expect(await run(["init", "https://shoutory.example.test"], {}, sink.io)).toBe(0);
    expect(init).toHaveBeenCalledWith("https://shoutory.example.test", process.cwd(), sink.io);
  });

  it("migrate reaches migrateCommand: with no owner URL it reports that variable and fails", async () => {
    const sink = io();
    expect(await run(["migrate"], {}, sink.io)).not.toBe(0);
    expect(sink.err.join("\n")).toContain("SHOUTORY_DATABASE_URL_OWNER");
  });
});

describe("a command failure is printed without a registered secret", () => {
  it.each(spellings(CANARY))("the message embeds the secret as %s", async (form) => {
    vi.mocked(migrateCommand).mockRejectedValueOnce(new Error(`connect failed near ${form}`));
    const sink = io();
    const code = await run(["migrate"], { SHOUTORY_HMAC_PEPPER: CANARY }, sink.io);
    expect(code).toBe(1);
    expect(sink.err).toHaveLength(1);
    for (const spelling of spellings(CANARY)) expect(sink.err[0]).not.toContain(spelling);
  });
});

const REFUSED = "key service refused the request";
const KEK = Buffer.alloc(32, 7).toString("base64");
// A port nothing listens on, so a command that goes on to open the database fails at once.
const WORKER_URL = "postgres://shoutory_worker:worker-test-secret-1@127.0.0.1:1/shoutory";

describe("the secrets commands with a key loader", () => {
  const refusing = () =>
    vi.fn<NonNullable<Composition["keys"]>>(async () => {
      throw new Error(REFUSED);
    });

  it.each([["secrets check"], ["secrets reseal"]])(
    "%s takes its ring from the loader, once, and reports the loader's refusal",
    async (command) => {
      const keys = refusing();
      const sink = io();
      const env = { SHOUTORY_DATABASE_URL_WORKER: WORKER_URL };
      expect(await run(command.split(" "), env, sink.io, { routes: () => undefined, keys })).toBe(1);
      expect(keys).toHaveBeenCalledTimes(1);
      const [seen, context] = keys.mock.calls[0] ?? [];
      expect(seen).toBe(env);
      expect(context?.operator.allows).toBeTypeOf("function");
      expect(sink.err.join("\n")).toContain(REFUSED);
    },
  );

  it.each([["secrets check"], ["secrets reseal"]])(
    "%s refuses a SHOUTORY_KEK_ variable, names it, prints no value and never asks the loader",
    async (command) => {
      const keys = refusing();
      const sink = io();
      const env = {
        SHOUTORY_DATABASE_URL_WORKER: WORKER_URL,
        SHOUTORY_ACTIVE_KEY_ID: "k1",
        SHOUTORY_KEK_K1: KEK,
      };
      expect(await run(command.split(" "), env, sink.io, { routes: () => undefined, keys })).toBe(1);
      expect(keys).not.toHaveBeenCalled();
      expect(sink.err.join("\n")).toContain("SHOUTORY_KEK_K1");
      expect(sink.err.join("\n")).not.toContain(KEK);
    },
  );
});

describe("the secrets commands after the key load", () => {
  const ring = () => new EnvKeyProvider({ SHOUTORY_ACTIVE_KEY_ID: "k1", SHOUTORY_KEK_K1: KEK });
  const loading = () => ({ routes: () => undefined, keys: async () => ring() });

  it.each([["secrets check"], ["secrets reseal"]])(
    "%s closes the operator policy it loaded with exactly once when it fails after the load",
    async (command) => {
      vi.mocked(createOperatorPolicy).mockClear();
      vi.mocked(closeEgress).mockClear();
      const env = { SHOUTORY_DATABASE_URL_WORKER: WORKER_URL };
      expect(await run(command.split(" "), env, io().io, loading())).toBe(1);
      const made = vi.mocked(createOperatorPolicy).mock.results.map((result) => result.value);
      expect(made).toHaveLength(1);
      expect(vi.mocked(closeEgress).mock.calls.map(([operator]) => operator)).toEqual(made);
    },
  );

  it.each(spellings(KEK))("prints no KEK for a failure after the load, planted as %s", async (planted) => {
    vi.mocked(sealedKeyIds).mockRejectedValueOnce(new Error(`listing failed near ${planted}`));
    const sink = io();
    const env = { SHOUTORY_DATABASE_URL_WORKER: WORKER_URL };
    expect(await run(["secrets", "check"], env, sink.io, loading())).toBe(1);
    const printed = sink.err.join("\n");
    expect(printed).toContain("listing failed");
    for (const form of spellings(KEK)) expect(printed).not.toContain(form);
  });
});
