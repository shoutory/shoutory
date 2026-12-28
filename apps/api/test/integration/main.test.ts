import { mkdirSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EnvKeyProvider, kekVariable } from "@shoutory/core/keys";
import {
  cloneTemplate,
  createRoleLogin,
  emptyDatabase,
  type RoleLogin,
  readTestEnv,
  type TestDatabase,
  withAdminClient,
} from "@shoutory/db/testing";
import { closeEgress } from "@shoutory/provider-sdk/egress";
import { createOperatorPolicy } from "@shoutory/provider-sdk/egress/policy";
import { listenLoopback } from "@shoutory/provider-sdk/loopback";
import { afterAll, beforeAll, describe, expect, inject, it, vi } from "vitest";
import { z } from "zod";
import { type Composition, main, type Started } from "../../src/main.js";
import { plantAbsentAdmin } from "../support/instance-admin.js";

vi.mock("@shoutory/provider-sdk/egress/policy", async (original) => {
  const actual = await original<typeof import("@shoutory/provider-sdk/egress/policy")>();
  return { ...actual, createOperatorPolicy: vi.fn(actual.createOperatorPolicy) };
});
vi.mock("@shoutory/provider-sdk/egress", async (original) => {
  const actual = await original<typeof import("@shoutory/provider-sdk/egress")>();
  return { ...actual, closeEgress: vi.fn(actual.closeEgress) };
});

const testEnv = readTestEnv();
const ROLES = ["owner", "app", "worker", "auth", "readonly"] as const;
const logins: Partial<Record<"app" | "worker" | "auth", RoleLogin>> = {};
const PEPPER = "pepper-for-main-tests-0123456789ab";

async function freePort(): Promise<number> {
  const probe = createServer();
  const port = await listenLoopback(probe);
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

// Only the app, worker and auth roles connect, through logins whose passwords start-up accepts; the others are never opened.
const urlFor = (role: string, db: TestDatabase) =>
  role === "app" || role === "worker" || role === "auth"
    ? (logins[role] as RoleLogin).url(db.name)
    : `postgres://shoutory_${role}:${role}-test-secret-1@localhost:5432/${db.name}`;

// A worker waits without a ledger folder, and one folder for two databases would make one of them look restored.
function ledgerOf(db: TestDatabase): string {
  const folder = join(scratch, "ledger", db.name);
  mkdirSync(folder, { recursive: true });
  return folder;
}

function envFor(db: TestDatabase, extra: Record<string, string>): NodeJS.ProcessEnv {
  return {
    TZ: "UTC",
    SHOUTORY_LEDGER_DIR: ledgerOf(db),
    SHOUTORY_ACTIVE_KEY_ID: "k1",
    SHOUTORY_KEK_K1: Buffer.alloc(32, 7).toString("base64"),
    SHOUTORY_HMAC_PEPPER: PEPPER,
    SHOUTORY_SESSION_SECRET: "session-for-main-tests-0123456789a",
    SHOUTORY_SMTP_URL: "smtp://mailer-test:smtp-test-secret-1@mail.invalid:587",
    SHOUTORY_PUBLIC_ORIGIN: "https://app.example.test",
    SHOUTORY_MAIL_FROM: "noreply@mail.example.test",
    // Tests listen on loopback only, never on all interfaces; the role is HTTP only unless a test asks for more.
    SHOUTORY_HOST: "127.0.0.1",
    SHOUTORY_ROLE: "api",
    SHOUTORY_SCRATCH_DIR: scratch,
    ...Object.fromEntries(
      ROLES.flatMap((role) => [
        [`SHOUTORY_DATABASE_PASSWORD_${role.toUpperCase()}`, `${role}-test-secret-1`],
        [`SHOUTORY_DATABASE_URL_${role.toUpperCase()}`, urlFor(role, db)],
      ]),
    ),
    ...extra,
  };
}

function io() {
  const err: string[] = [];
  return { err, io: { stdout: () => undefined, stderr: (line: string) => void err.push(line) } };
}

const refusal = (started: Started): number => {
  expect("server" in started).toBe(false);
  return (started as { exitCode: number }).exitCode;
};

let migrated: TestDatabase;
let blank: TestDatabase;
let scratch: string;
beforeAll(async () => {
  scratch = await mkdtemp(join(tmpdir(), "main-scratch-"));
  migrated = await cloneTemplate(testEnv, inject("shoutoryTemplate"));
  blank = await emptyDatabase(testEnv);
  logins.app = await createRoleLogin(testEnv, "app");
  logins.worker = await createRoleLogin(testEnv, "worker");
  logins.auth = await createRoleLogin(testEnv, "auth");
});
afterAll(async () => {
  await migrated.drop();
  await blank.drop();
  await Promise.all(Object.values(logins).map((login) => login.drop()));
  await rm(scratch, { recursive: true, force: true });
});

// `worker` runs no HTTP, `all` runs HTTP and the worker in one process; both beat before the start returns.
describe("process roles", () => {
  const NO_MAIL = { SHOUTORY_SMTP_URL: undefined, SHOUTORY_MAIL_FROM: undefined };

  it.each([
    ["worker", "a mail server", {}],
    ["all", "a mail server", {}],
    ["worker", "no mail server", NO_MAIL],
    ["all", "no mail server", NO_MAIL],
  ] as const)("role %s with %s beats at once, and only `all` listens", async (role, _mail, unset) => {
    const db = await cloneTemplate(testEnv, inject("shoutoryTemplate"));
    const sink = io();
    const port = await freePort();
    const own = { SHOUTORY_PORT: String(port), SHOUTORY_WORKER_HEALTH_PORT: String(await freePort()) };
    const env = { ...envFor(db, { SHOUTORY_ROLE: role, ...own }), ...unset };
    const started = await main([], env, sink.io);
    try {
      const beats = await withAdminClient(testEnv, db.name, (admin) =>
        admin.query("SELECT role FROM app.worker_heartbeats"),
      );
      expect(beats.rows).toEqual([{ role }]);
      expect("server" in started).toBe(role === "all");
      if (role === "worker") await expect(fetch(`http://127.0.0.1:${port}/healthz`)).rejects.toThrow();
      else {
        const mode = await (await fetch(`http://127.0.0.1:${port}/api/v1/instance/signup`)).json();
        expect(mode).toMatchObject({ data: { mail: _mail === "a mail server" } });
      }
    } finally {
      const running = "server" in started ? started.server : "worker" in started ? started.worker : undefined;
      await running?.close();
      await db.drop();
    }
  });
});

// A worker has no API: what an orchestrator asks it is answered on a port of its own.
describe("the worker's health port", () => {
  const ask = (port: number, path: string) => fetch(`http://127.0.0.1:${port}${path}`);
  const workerEnv = (db: TestDatabase, port: number) =>
    envFor(db, { SHOUTORY_ROLE: "worker", SHOUTORY_WORKER_HEALTH_PORT: String(port) });

  it("answers /healthz and /readyz and nothing else, and closes with the worker", async () => {
    const db = await cloneTemplate(testEnv, inject("shoutoryTemplate"));
    const port = await freePort();
    const started = await main([], workerEnv(db, port), io().io);
    try {
      expect((await ask(port, "/healthz")).status).toBe(200);
      expect((await ask(port, "/readyz")).status).toBe(200);
      for (const path of ["/", "/statusz", "/api/v1/instance/signup", "/readyz/x"])
        expect((await ask(port, path)).status).toBe(404);
      expect((await fetch(`http://127.0.0.1:${port}/healthz`, { method: "POST" })).status).toBe(404);
    } finally {
      await ("worker" in started ? started.worker.close() : undefined);
      await expect(ask(port, "/healthz")).rejects.toThrow();
      await db.drop();
    }
  });

  // A copy whose worker waits must not be counted as a worker: it is unheard of, or heard of as the API alone.
  it.each([
    ["worker", []],
    ["all", [{ role: "api" }]],
  ])(
    "answers before a restored copy lets the %s role's worker start, and says it is not ready",
    async (role, rows) => {
      const db = await cloneTemplate(testEnv, inject("shoutoryTemplate"));
      await withAdminClient(testEnv, db.name, (admin) =>
        admin.query("UPDATE app.restore_state SET holding = true"),
      );
      const port = await freePort();
      // Where the process serves the API, the API answers these; elsewhere the worker's own port does.
      const env = {
        ...workerEnv(db, port),
        SHOUTORY_ROLE: role,
        ...(role === "all" && { SHOUTORY_PORT: String(port) }),
      };
      const started = await main([], env, io().io);
      try {
        expect((await ask(port, "/healthz")).status).toBe(200);
        const answer = await ask(port, "/readyz");
        expect([answer.status, answer.headers.get("retry-after")]).toEqual([503, "5"]);
        expect(await answer.text()).not.toContain("restore");
        const beats = await withAdminClient(testEnv, db.name, (admin) =>
          admin.query("SELECT role FROM app.worker_heartbeats"),
        );
        expect(beats.rows).toEqual(rows);
      } finally {
        const running =
          "server" in started ? started.server : "worker" in started ? started.worker : undefined;
        await running?.close();
        await db.drop();
      }
    },
  );
});

describe("process entry refusals", () => {
  it.each([
    ["a TZ other than UTC", (db: TestDatabase) => envFor(db, { TZ: "Africa/Cairo" }), "TZ"],
    [
      "a missing public origin",
      (db: TestDatabase) => ({ ...envFor(db, {}), SHOUTORY_PUBLIC_ORIGIN: undefined }),
      "SHOUTORY_PUBLIC_ORIGIN",
    ],
    [
      "a mail server with no sender",
      (db: TestDatabase) => ({ ...envFor(db, {}), SHOUTORY_MAIL_FROM: undefined }),
      "SHOUTORY_MAIL_FROM",
    ],
  ])(
    "main refuses %s before listening, names it and prints no secret value",
    async (_name, makeEnv, named) => {
      const sink = io();
      const started = await main([], makeEnv(migrated), sink.io);
      expect(refusal(started)).toBeGreaterThan(0);
      const printed = sink.err.join("\n");
      expect(printed).toContain(named);
      expect(printed).not.toContain(PEPPER);
    },
  );

  // An endpoint can carry userinfo or a token: the refusal names the setting and prints none of the value. The telemetry
  // module runs when `main` is first imported, so the env is stubbed and the modules are reset before a fresh import.
  it("main refuses a bad telemetry endpoint with exit code 1, names it and prints no part of its value", async () => {
    vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", "http://user:endpoint-canary-0001@");
    vi.resetModules();
    try {
      const { main: fresh } = await import("../../src/main.js");
      const sink = io();
      const started = await fresh([], envFor(migrated, {}), sink.io);
      expect(refusal(started)).toBe(1);
      expect(sink.err.join("\n")).toContain("OTEL_EXPORTER_OTLP_ENDPOINT");
      expect(sink.err.join("\n")).not.toContain("endpoint-canary-0001");
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });

  it("main refuses a missing migration before listening and names it", async () => {
    const sink = io();
    const port = await freePort();
    const started = await main([], envFor(blank, { SHOUTORY_PORT: String(port) }), sink.io);
    expect(refusal(started)).toBeGreaterThan(0);
    expect(sink.err.join("\n")).toMatch(/migrations? .*not applied|run the migrate command/);
    await expect(fetch(`http://127.0.0.1:${port}/healthz`)).rejects.toThrow();
  });
});

// A copy that reported and stayed unsigned would be named as vanished for a day.
describe("a start that fails after the copy's first report", () => {
  it("leaves no vanished copy behind for a worker whose report is refused halfway", async () => {
    const db = await cloneTemplate(testEnv, inject("shoutoryTemplate"));
    const admin = <T>(sql: string) =>
      withAdminClient(testEnv, db.name, (client) => client.query(sql).then((found) => found.rows as T[]));
    try {
      await admin("ALTER TABLE app.copy_minutes ADD CONSTRAINT refused_minute CHECK (false) NOT VALID");
      const env = envFor(db, {
        SHOUTORY_ROLE: "worker",
        SHOUTORY_WORKER_HEALTH_PORT: String(await freePort()),
      });
      expect(refusal(await main([], env, io().io))).toBeGreaterThan(0);
      const beats = await admin("SELECT stopped_at IS NOT NULL AS stopped FROM app.worker_heartbeats");
      expect(beats).toEqual([{ stopped: true }]);
    } finally {
      await db.drop();
    }
  });

  it.each(["api", "all"])(
    "leaves no vanished copy behind where role %s finds its port taken",
    async (role) => {
      const db = await cloneTemplate(testEnv, inject("shoutoryTemplate"));
      const taken = createServer();
      const port = await listenLoopback(taken);
      try {
        const env = envFor(db, { SHOUTORY_ROLE: role, SHOUTORY_PORT: String(port) });
        expect(refusal(await main([], env, io().io))).toBeGreaterThan(0);
        const beats = await withAdminClient(testEnv, db.name, (admin) =>
          admin.query("SELECT stopped_at IS NOT NULL AS stopped FROM app.worker_heartbeats"),
        );
        expect(beats.rows).toEqual([{ stopped: true }]);
      } finally {
        await new Promise((resolve) => taken.close(resolve));
        await db.drop();
      }
    },
  );
});

describe("process entry and held key ids", () => {
  it.each(["api", "worker"])("%s refuses a start with a key missing", async (role) => {
    const held = await cloneTemplate(testEnv, inject("shoutoryTemplate"));
    try {
      await withAdminClient(testEnv, held.name, (admin) =>
        admin.query(
          `INSERT INTO app.email_outbox (id, recipient, template, locale, vars, link_ciphertext, link_iv, link_auth_tag,
               link_wrap_iv, link_wrap_tag, link_wrapped_dek, link_key_id, link_format_version, link_generation, link_digest)
             VALUES (uuidv7(), 'held-1@example.test', 'verify_email', 'en', '{}', '\\x01', '\\x01', '\\x01', '\\x01', '\\x01',
               '\\x01', 'held', 1, 0, $1)`,
          ["d".repeat(64)],
        ),
      );
      const sink = io();
      const port = await freePort();
      const env = envFor(held, {
        SHOUTORY_ROLE: role,
        SHOUTORY_PORT: String(port),
        SHOUTORY_WORKER_HEALTH_PORT: String(port),
      });
      const started = await main([], env, sink.io);
      try {
        expect(refusal(started)).toBeGreaterThan(0);
        expect(sink.err.join("\n")).toContain("held");
        await expect(fetch(`http://127.0.0.1:${port}/healthz`)).rejects.toThrow();
        const beats = await withAdminClient(testEnv, held.name, (admin) =>
          admin.query("SELECT 1 FROM app.worker_heartbeats"),
        );
        expect(beats.rows).toEqual([]);
      } finally {
        await ("worker" in started ? started.worker.close() : undefined);
        await ("server" in started ? started.server.close() : undefined);
      }
    } finally {
      await held.drop();
    }
  });
});

describe("process entry with a key loader", () => {
  const ringOf = (id: string) =>
    new EnvKeyProvider({
      SHOUTORY_ACTIVE_KEY_ID: id,
      [kekVariable(id)]: Buffer.alloc(32, 3).toString("base64"),
    });
  // The environment carries no key variable: the ring can only come from the loader.
  const withoutKeys = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => ({
    ...env,
    SHOUTORY_ACTIVE_KEY_ID: undefined,
    SHOUTORY_KEK_K1: undefined,
  });

  it.each(["api", "worker", "all"] as const)(
    "role %s starts with the ring the loader supplies, which it asks once",
    async (role) => {
      const db = await cloneTemplate(testEnv, inject("shoutoryTemplate"));
      const keys = vi.fn<NonNullable<Composition["keys"]>>(async () => ringOf("cloud-k"));
      const sink = io();
      const port = await freePort();
      const own = { SHOUTORY_PORT: String(port), SHOUTORY_WORKER_HEALTH_PORT: String(await freePort()) };
      const env = withoutKeys(envFor(db, { SHOUTORY_ROLE: role, ...own }));
      const started = await main([], env, sink.io, { routes: () => undefined, keys });
      try {
        if (!("server" in started) && !("worker" in started)) {
          throw new Error(`did not start: ${sink.err.join("; ")}`);
        }
        expect(keys).toHaveBeenCalledTimes(1);
      } finally {
        const running =
          "server" in started ? started.server : "worker" in started ? started.worker : undefined;
        await running?.close();
        await db.drop();
      }
    },
  );

  it("refuses a sealed row whose key id is not in the loader's ring before listening, and names the key id", async () => {
    const held = await cloneTemplate(testEnv, inject("shoutoryTemplate"));
    try {
      await withAdminClient(testEnv, held.name, (admin) =>
        admin.query(
          `INSERT INTO app.email_outbox (id, recipient, template, locale, vars, link_ciphertext, link_iv, link_auth_tag,
               link_wrap_iv, link_wrap_tag, link_wrapped_dek, link_key_id, link_format_version, link_generation, link_digest)
             VALUES (uuidv7(), 'held-2@example.test', 'verify_email', 'en', '{}', '\\x01', '\\x01', '\\x01', '\\x01', '\\x01',
               '\\x01', 'held', 1, 0, $1)`,
          ["d".repeat(64)],
        ),
      );
      const sink = io();
      const port = await freePort();
      const keys = vi.fn<NonNullable<Composition["keys"]>>(async () => ringOf("cloud-k"));
      const env = withoutKeys(envFor(held, { SHOUTORY_PORT: String(port) }));
      const started = await main([], env, sink.io, { routes: () => undefined, keys });
      expect(refusal(started)).toBeGreaterThan(0);
      expect(sink.err.join("\n")).toContain("held");
      await expect(fetch(`http://127.0.0.1:${port}/healthz`)).rejects.toThrow();
    } finally {
      await held.drop();
    }
  });
});

describe("the egress policy", () => {
  it("one policy object serves all four callers and its pools are closed at shutdown", async () => {
    vi.mocked(createOperatorPolicy).mockClear();
    vi.mocked(closeEgress).mockClear();
    const sink = io();
    const port = await freePort();
    const started = await main(
      [],
      envFor(migrated, { SHOUTORY_PORT: String(port), SHOUTORY_ROLE: "all" }),
      sink.io,
    );
    if (!("server" in started)) throw new Error(`did not start: ${sink.err.join("; ")}`);
    expect(createOperatorPolicy).toHaveBeenCalledTimes(1);
    expect(closeEgress).not.toHaveBeenCalled();
    await started.server.close();
    const [operator] = vi.mocked(createOperatorPolicy).mock.results;
    expect(vi.mocked(closeEgress).mock.calls).toEqual([[operator?.value]]);
  });
});

const WEB = {
  "sec-fetch-site": "same-origin",
  "x-shoutory-client": "web",
  origin: "https://app.example.test",
  "content-type": "application/json",
};
const PROBE = "/api/v1/composition-probe";

const probeRoutes: Composition["routes"] = ({ defineRoute }) => {
  defineRoute({
    method: "post",
    path: PROBE,
    policy: "session",
    access: "user",
    body: z.strictObject({ name: z.string().min(1) }),
    handler: ({ body }) => ({ greeted: body.name }),
  });
  defineRoute({
    method: "get",
    path: `${PROBE}/ping`,
    policy: "session",
    access: "user",
    handler: () => ({ ping: true }),
  });
};

async function bootWith(composition: Composition | undefined, extra: Record<string, string> = {}) {
  const db = await cloneTemplate(testEnv, inject("shoutoryTemplate"));
  const port = await freePort();
  const sink = io();
  const started = await main([], envFor(db, { SHOUTORY_PORT: String(port), ...extra }), sink.io, composition);
  if (!("server" in started)) throw new Error(`did not start: ${sink.err.join("; ")}`);
  const base = `http://127.0.0.1:${port}`;
  const close = async () => {
    await started.server.close();
    await db.drop();
  };
  return { db, base, close };
}

// A member signs up and signs in over the wire; the address is marked verified directly, as no mail is delivered here.
async function sessionOn(db: TestDatabase, base: string): Promise<string> {
  const email = "composition-1@example.test";
  const password = "password-test-1234";
  await withAdminClient(testEnv, db.name, (admin) =>
    admin.query("INSERT INTO app.instance_settings (key, value) VALUES ('signup_enabled', 'true'::jsonb)"),
  );
  await withAdminClient(testEnv, db.name, plantAbsentAdmin);
  const up = await fetch(`${base}/api/auth/sign-up/email`, {
    method: "POST",
    headers: WEB,
    body: JSON.stringify({ name: "Test", email, password }),
  });
  expect(up.status).toBe(200);
  await withAdminClient(testEnv, db.name, (admin) =>
    admin.query('UPDATE auth."user" SET email_verified = true WHERE email = $1', [email]),
  );
  const answer = await fetch(`${base}/api/auth/sign-in/email`, {
    method: "POST",
    headers: WEB,
    body: JSON.stringify({ email, password }),
  });
  expect(answer.status).toBe(200);
  return answer.headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
}

type Booted = Awaited<ReturnType<typeof bootWith>>;

async function shellRoot(): Promise<string> {
  const webRoot = await mkdtemp(join(tmpdir(), "main-web-"));
  await writeFile(join(webRoot, "index.html"), "<html><script>1</script><body>shell</body></html>");
  return webRoot;
}

const CROSS_SITE = { "sec-fetch-site": "cross-site", origin: "https://evil.example.test" };
const REFUSED = [
  ["has no session", false, { name: "x" }, {}, 401, "unauthenticated"],
  ["has a wrong origin", true, { name: "x" }, CROSS_SITE, 403, "csrf_rejected"],
  ["has a wrong origin and no session", false, { name: "x" }, CROSS_SITE, 401, "unauthenticated"],
  ["has a malformed body", true, { name: "" }, {}, 400, "validation_failed"],
] as const;

async function bootComposed(webRoot: string) {
  const seen: { keys: string[] } = { keys: [] };
  const routes: Composition["routes"] = (register) => {
    seen.keys = Object.keys(register);
    probeRoutes(register);
  };
  const booted = await bootWith({ routes }, { SHOUTORY_WEB_ROOT: webRoot });
  return { booted, seen, cookie: await sessionOn(booted.db, booted.base) };
}

// One boot and one member serve every case: the cases only read.
describe("a server started with a composition", () => {
  let webRoot: string;
  let booted: Booted;
  let cookie: string;
  let seen: { keys: string[] };
  beforeAll(async () => {
    webRoot = await shellRoot();
    ({ booted, cookie, seen } = await bootComposed(webRoot));
  });
  afterAll(async () => {
    await booted?.close();
    await rm(webRoot, { recursive: true, force: true });
  });

  it.each(REFUSED)(
    "a request that %s is refused with the core error shape",
    async (_name, signedIn, body, headers, status, code) => {
      const answer = await fetch(`${booted.base}${PROBE}`, {
        method: "POST",
        headers: { ...WEB, ...headers, ...(signedIn ? { cookie } : {}) },
        body: JSON.stringify(body),
      });
      expect(answer.status).toBe(status);
      expect(await answer.json()).toMatchObject({ error: { code } });
    },
  );

  it("answers a signed-in member in the data envelope and never lets a shared cache keep it", async () => {
    const answer = await fetch(`${booted.base}${PROBE}`, {
      method: "POST",
      headers: { ...WEB, cookie },
      body: JSON.stringify({ name: "ada" }),
    });
    expect(answer.status).toBe(200);
    expect(answer.headers.get("cache-control")).toBe("no-store");
    expect(await answer.json()).toEqual({ data: { greeted: "ada" } });
  });

  it("hands the composition a handle that holds defineRoute and nothing else", () => {
    expect(seen.keys).toEqual(["defineRoute"]);
  });

  it("does not let the shell route shadow a composition route", async () => {
    const answer = await fetch(`${booted.base}${PROBE}/ping`, { headers: { ...WEB, cookie } });
    expect(answer.status).toBe(200);
    expect(await answer.json()).toEqual({ data: { ping: true } });
  });

  // Last: the server drops the connection after refusing the body, and a case that reused it would be reset.
  it("refuses an oversized body with payload_too_large", async () => {
    const answer = await fetch(`${booted.base}${PROBE}`, {
      method: "POST",
      headers: { ...WEB, cookie },
      body: JSON.stringify({ name: "x".repeat(1024 * 1024 + 1) }),
    });
    expect(answer.status).toBe(413);
    expect(await answer.json()).toMatchObject({ error: { code: "payload_too_large" } });
  });
});

describe("a server started with no composition", () => {
  let webRoot: string;
  let booted: Booted;
  beforeAll(async () => {
    webRoot = await shellRoot();
    booted = await bootWith(undefined, { SHOUTORY_WEB_ROOT: webRoot });
  });
  afterAll(async () => {
    await booted?.close();
    await rm(webRoot, { recursive: true, force: true });
  });

  it("answers an unknown api path not_found and still serves the shell", async () => {
    const unknown = await fetch(`${booted.base}${PROBE}/ping`);
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toMatchObject({ error: { code: "not_found" } });
    const shell = await fetch(`${booted.base}/some/page`);
    expect(shell.status).toBe(200);
    expect(await shell.text()).toContain("shell");
  });
});

// The server's own start-up gives the domain check its TXT lookup: without it the check answers service_unavailable.
describe("a started server checks a company domain through its lookup", () => {
  it("answers the check with a result of the lookup, never with unavailable", async () => {
    const booted = await bootWith(undefined);
    try {
      const cookie = await sessionOn(booted.db, booted.base);
      const domainId = await withAdminClient(testEnv, booted.db.name, async (admin) => {
        const org = await admin.query(
          "INSERT INTO app.organizations (name, slug, type) VALUES ('wired', 'wired', 'team') RETURNING id",
        );
        await admin.query(
          `INSERT INTO app.organization_members (organization_id, user_id, org_role)
             SELECT $1, id, 'owner' FROM auth."user" WHERE email = 'composition-1@example.test'`,
          [org.rows[0].id],
        );
        const domain = await admin.query(
          `INSERT INTO app.organization_sso_domains (organization_id, domain)
             VALUES ($1, 'wired.example.test') RETURNING id`,
          [org.rows[0].id],
        );
        return { org: org.rows[0].id as string, domain: domain.rows[0].id as string };
      });
      const answer = await fetch(
        `${booted.base}/api/v1/organizations/${domainId.org}/sso/domains/${domainId.domain}/check`,
        { method: "POST", headers: { ...WEB, cookie }, body: "{}" },
      );
      const body = (await answer.json()) as { error?: { code?: string } };
      expect([answer.status, body.error?.code]).not.toContain("service_unavailable");
      expect(answer.status).not.toBe(503);
    } finally {
      await booted.close();
    }
  });
});

describe("process entry start", () => {
  it("main starts on a migrated database, answers /healthz and /readyz and closes", async () => {
    const sink = io();
    const port = await freePort();
    // Role `all` runs the worker too, so its first beat makes /readyz ready.
    const started = await main(
      [],
      envFor(migrated, { SHOUTORY_PORT: String(port), SHOUTORY_ROLE: "all" }),
      sink.io,
    );
    if (!("server" in started)) throw new Error(`did not start: ${sink.err.join("; ")}`);
    try {
      expect((await fetch(`http://127.0.0.1:${port}/healthz`)).status).toBe(200);
      expect((await fetch(`http://127.0.0.1:${port}/readyz`)).status).toBe(200);
    } finally {
      await started.server.close();
    }
  });

  it("a command in argv runs the command entry and returns its exit code without listening", async () => {
    const sink = io();
    const started = await main(["nonsense"], envFor(migrated, {}), sink.io);
    expect(refusal(started)).toBe(2);
  });
});
