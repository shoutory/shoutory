import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliCompressSync, brotliDecompressSync, gunzipSync, gzipSync } from "node:zlib";
import { parseStorageEnv } from "@shoutory/core/config";
import { EnvKeyProvider } from "@shoutory/core/keys";
import { createAppPool } from "@shoutory/db/pool";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { testAuth } from "../../test/support/auth.js";
import { createApp } from "../app.js";
import { defineRoute } from "../http/define-route.js";
import { createLogger } from "../logging/logger.js";
import { createS3Presigner, type S3Presigner } from "../storage/s3-driver.js";
import { registerStatic } from "./static.js";

const SHELL = "<!doctype html><title>shell-marker-1</title>";
const SECRET = "outside-the-static-root-marker";
const BIG = `export const marker = "${"compressible-text-".repeat(200)}";`;
let root: string;
let app: ReturnType<typeof createApp>;

const newApp = (extra: { webRoot?: string; presigner?: S3Presigner } = {}) => {
  const publicOrigin = "https://app.example.test";
  const pool = createAppPool("postgres://shoutory_app:app-test-secret-1@127.0.0.1:1/none", () => undefined);
  const keys = new EnvKeyProvider({
    SHOUTORY_ACTIVE_KEY_ID: "k1",
    SHOUTORY_KEK_K1: Buffer.alloc(32, 1).toString("base64"),
  });
  const logger = createLogger({ secrets: [], stream: { write: () => undefined } });
  return createApp({
    publicOrigin,
    trustedProxies: [],
    pool,
    keys,
    logger,
    auth: testAuth(pool, keys, logger, publicOrigin),
    ...extra,
  });
};

beforeAll(() => {
  const base = mkdtempSync(join(tmpdir(), "shoutory-static-"));
  root = join(base, "dist");
  mkdirSync(join(root, "assets"), { recursive: true });
  // A file under api/ exists in the build folder; the api prefix is never a static path.
  mkdirSync(join(root, "api"));
  writeFileSync(join(root, "api", "inside.txt"), SECRET);
  writeFileSync(join(root, "index.html"), SHELL);
  writeFileSync(join(root, "assets", "app-abc123.js"), "export const marker = 1;");
  writeFileSync(join(base, "secret.txt"), SECRET);
  writeFileSync(join(root, "assets", "big-abc123.js"), BIG);
  writeFileSync(join(root, "assets", "big-abc123.js.br"), brotliCompressSync(BIG));
  writeFileSync(join(root, "assets", "big-abc123.js.gz"), gzipSync(BIG));
  writeFileSync(join(root, "assets", "gzonly-abc123.js"), BIG);
  writeFileSync(join(root, "assets", "gzonly-abc123.js.gz"), gzipSync(BIG));
  writeFileSync(join(root, "assets", "plain-abc123.js"), BIG);
  writeFileSync(join(root, "assets", "pic-abc123.png"), "png-bytes");
  app = newApp();
  registerStatic(app, root);
});

afterAll(() => rmSync(join(root, ".."), { recursive: true, force: true }));

const get = (path: string) =>
  Promise.resolve(app.request(path, {}, { incoming: { socket: { remoteAddress: "192.0.2.1" } } }));

const GRANTING = ["/oauth/consent?client_id=c&sig=s", "/device"];
// The pages a link with a secret opens, and the root.
const SECRET_PAGES = [
  "/auth/verify",
  "/auth/reset",
  "/auth/choose-password",
  "/auth/link",
  "/invite",
  "/org-invite",
  "/share/calendar",
  "/share/preview",
  "/share/connect",
  "/",
];

describe("static handler", () => {
  it.each(["/", "/calendar/2026-11", "/settings"])(
    "serves the SPA shell for %s with the CSP and security headers",
    async (path) => {
      const response = await get(path);
      expect(response.status).toBe(200);
      expect(await response.text()).toBe(SHELL);
      const csp = response.headers.get("content-security-policy") ?? "";
      for (const directive of [
        "default-src 'self'",
        "script-src 'self'",
        "style-src 'self'",
        "img-src 'self' data: blob:",
        "connect-src 'self'",
        "object-src 'none'",
        "base-uri 'none'",
        "form-action 'self'",
        "frame-ancestors 'none'",
      ]) {
        expect(csp).toContain(directive);
      }
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      expect(response.headers.get("cache-control")).toMatch(/no-cache|no-store/);
    },
  );

  it.each(GRANTING)("%s cannot be framed or stored: it gives an app access", async (path) => {
    const response = await get(path);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(response.headers.get("x-frame-options")).toBe("DENY");
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it.each(SECRET_PAGES)("the shell for the page %s is never stored and sends no referrer", async (path) => {
    const response = await get(path);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
  });

  it.each(["/index.html", "/calendar", ...SECRET_PAGES])(
    "asks search engines not to index the page %s",
    async (path) => {
      expect((await get(path)).headers.get("x-robots-tag")).toBe("noindex");
    },
  );

  it("leaves an asset without an indexing rule", async () => {
    expect((await get("/assets/app-abc123.js")).headers.get("x-robots-tag")).toBeNull();
  });

  it("caches a fingerprinted asset as immutable", async () => {
    const response = await get("/assets/app-abc123.js");
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(response.headers.get("content-type")).toContain("javascript");
  });
});

// The browser sends a file straight to the storage, at the public endpoint the upload address is signed for.
const s3Presigner = (pathStyle: "true" | "false") =>
  createS3Presigner(
    parseStorageEnv({
      SHOUTORY_STORAGE_DRIVER: "s3",
      SHOUTORY_S3_ENDPOINT: "http://storage-internal:9000",
      SHOUTORY_S3_PUBLIC_ENDPOINT: "https://files.example.test:8443",
      SHOUTORY_S3_REGION: "us-east-1",
      SHOUTORY_S3_BUCKET: "unit-bucket-1",
      SHOUTORY_S3_FORCE_PATH_STYLE: pathStyle,
      SHOUTORY_S3_ACCESS_KEY_ID: "canary-access-id-1",
      SHOUTORY_S3_SECRET_ACCESS_KEY: "canary-secret-key-1",
    }) as Parameters<typeof createS3Presigner>[0],
  );

describe("where the page may send data", () => {
  it.each([
    {
      storage: "S3 with the bucket in the path",
      presigner: s3Presigner("true"),
      policy: "connect-src 'self' https://files.example.test:8443",
    },
    {
      storage: "S3 with the bucket in the host name",
      presigner: s3Presigner("false"),
      policy:
        "connect-src 'self' https://files.example.test:8443 https://unit-bucket-1.files.example.test:8443",
    },
    { storage: "the filesystem", presigner: undefined, policy: "connect-src 'self'" },
  ])("with $storage it is this server and the upload address, nothing wider", async (row) => {
    const stored = newApp(row.presigner === undefined ? {} : { presigner: row.presigner });
    registerStatic(stored, root);

    const response = await stored.request("/", {}, { incoming: { socket: { remoteAddress: "192.0.2.1" } } });

    const directives = (response.headers.get("content-security-policy") ?? "").split(";");
    expect(directives.map((one) => one.trim()).filter((one) => one.startsWith("connect-src"))).toEqual([
      row.policy,
    ]);
  });
});

describe("static handler paths", () => {
  it("lists no directory and serves no file that is missing", async () => {
    const directory = await get("/assets/");
    expect(directory.status).toBe(404);
    expect(await directory.text()).not.toContain("app-abc123.js");
    expect((await get("/assets/missing.js")).status).toBe(404);
  });

  it.each([
    // The URL parser folds dot segments into the root, so the file is simply missing there (404).
    ["/../secret.txt", 404],
    ["/assets/../../secret.txt", 404],
    ["/%2e%2e/secret.txt", 404],
    ["/assets/%2e%2e/%2e%2e/secret.txt", 404],
    ["//secret.txt", 404],
    // An encoded separator survives the parser; the handler refuses a decoded path with `..`, `\` or NUL.
    ["/..%2fsecret.txt", 400],
    ["/assets/..%5c..%5csecret.txt", 400],
    ["/assets/app-abc123.js%00.txt", 400],
    // A colon names an NTFS alternate data stream on Windows: `index.html::$DATA` would read the file itself.
    ["/index.html::$DATA", 400],
    // The api prefix is checked before any file lookup: a file of that name inside the root is not served.
    ["/api/inside.txt", 404],
  ])("never serves a file outside the root for %s (status %i)", async (path, status) => {
    const response = await get(path);
    expect(await response.text()).not.toContain(SECRET);
    expect(response.status).toBe(status);
  });

  // A client that looks for a description of this server must not be handed a web page as one.
  it.each(["/.well-known/nothing", "/.well-known/openid-configuration", "/.well-known"])(
    "answers %s, which nothing serves, as not found and never as the web page",
    async (path) => {
      expect((await get(path)).status).toBe(404);
    },
  );

  it("answers an API path that does not exist with the 404 envelope, never the SPA shell", async () => {
    const response = await get("/api/v1/nothing");
    expect(response.status).toBe(404);
    expect(((await response.json()) as { error: { code: string } }).error.code).toBe("not_found");
  });
});

const ask = (path: string, acceptEncoding?: string, method = "GET") =>
  Promise.resolve(
    app.request(
      path,
      { method, headers: acceptEncoding === undefined ? {} : { "Accept-Encoding": acceptEncoding } },
      { incoming: { socket: { remoteAddress: "192.0.2.1" } } },
    ),
  );
const decoded = async (response: Response) => {
  const bytes = Buffer.from(await response.arrayBuffer());
  const encoding = response.headers.get("content-encoding");
  if (encoding === "br") return brotliDecompressSync(bytes).toString("utf8");
  if (encoding === "gzip") return gunzipSync(bytes).toString("utf8");
  return bytes.toString("utf8");
};

describe("static handler compression", () => {
  it.each([
    ["br", "br"],
    ["gzip", "gzip"],
    ["br;q=0.5, gzip;q=1", "br"],
    ["br;q=0, gzip;q=0", null],
    ["*;q=0", null],
    ["BR", "br"],
    ["br;q=abc", null],
    ["br;q=abc, gzip", "gzip"],
    ["br;q=0.0, gzip", "gzip"],
    ["br;q=0.0", null],
    ["*", "br"],
    ["br;q=0, *", "gzip"],
    [undefined, null],
  ])("Accept-Encoding %s answers %s", async (accept, encoding) => {
    const response = await ask("/assets/big-abc123.js", accept);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-encoding")).toBe(encoding);
    expect(response.headers.get("content-type")).toContain("javascript");
    expect(await decoded(response)).toBe(BIG);
  });

  it("falls back to the next choice when a sibling is missing", async () => {
    const gzip = await ask("/assets/gzonly-abc123.js", "br, gzip");
    expect(gzip.headers.get("content-encoding")).toBe("gzip");
    expect(await decoded(gzip)).toBe(BIG);
    const plain = await ask("/assets/plain-abc123.js", "br, gzip");
    expect(plain.headers.get("content-encoding")).toBeNull();
    expect(await decoded(plain)).toBe(BIG);
  });

  it("serves the shell compressed once and it decodes to the shell", async () => {
    const response = await ask("/", "br");
    expect(response.headers.get("content-encoding")).toBe("br");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("content-security-policy")).toContain("script-src");
    expect(await decoded(response)).toBe(SHELL);
  });
});

describe("static handler compression headers", () => {
  it.each([
    ["/assets/big-abc123.js", "br", true],
    ["/assets/big-abc123.js", undefined, true],
    ["/assets/plain-abc123.js", "br", true],
    ["/", "br", true],
    ["/", undefined, true],
    ["/assets/pic-abc123.png", "br", false],
  ])("Vary for %s asking %s is %s", async (path, accept, varies) => {
    const response = await ask(path, accept);
    expect(response.headers.get("vary")?.toLowerCase().includes("accept-encoding") ?? false).toBe(varies);
  });

  it("keeps the immutable cache rule on a compressed asset", async () => {
    const response = await ask("/assets/big-abc123.js", "br");
    expect(response.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
  });

  it("HEAD answers the same headers as GET and no body", async () => {
    const get = await ask("/assets/big-abc123.js", "br");
    const head = await ask("/assets/big-abc123.js", "br", "HEAD");
    expect(head.status).toBe(200);
    for (const name of ["content-encoding", "vary", "content-type", "cache-control"]) {
      expect(head.headers.get(name)).toBe(get.headers.get(name));
    }
    expect(head.headers.get("content-encoding")).toBe("br");
    expect((await head.arrayBuffer()).byteLength).toBe(0);
  });

  it.each([
    "/assets/big-abc123.js.br",
    "/assets/big-abc123.js.gz",
    "/assets/big-abc123.js.BR",
    "/assets/big-abc123.js.Gz",
  ])("%s is never served as a file of its own", async (path) => {
    const response = await ask(path, "br, gzip");
    expect(response.status).toBe(404);
  });
});

describe("static route ordering", () => {
  it("a GET route added after app creation is not shadowed by the shell when the static route is registered last", async () => {
    const late = newApp();
    defineRoute(late, {
      method: "get",
      path: "/test/late",
      policy: "public",
      access: "none",
      handler: () => ({ late: true }),
    });
    registerStatic(late, root);
    const response = await late.request(
      "/test/late",
      {},
      { incoming: { socket: { remoteAddress: "192.0.2.1" } } },
    );
    expect(await response.json()).toEqual({ data: { late: true } });
  });
});

const sha256 = (text: string) => `'sha256-${createHash("sha256").update(text, "utf8").digest("base64")}'`;
const MODULE = '<script type="module" src="/assets/main-abc123.js"></script>';
const shellWith = (...inline: string[]) =>
  `<!doctype html><head>${inline.map((text) => `<script>${text}</script>`).join("")}${MODULE}</head>`;

function webRootWith(html: string | null): string {
  const dir = mkdtempSync(join(tmpdir(), "shoutory-webroot-"));
  if (html !== null) writeFileSync(join(dir, "index.html"), html);
  return dir;
}

const scriptSrcOf = async (webRoot: string) => {
  const response = await newApp({ webRoot }).request(
    "/",
    {},
    { incoming: { socket: { remoteAddress: "192.0.2.1" } } },
  );
  expect(response.status).toBe(200);
  const csp = response.headers.get("content-security-policy") ?? "";
  return csp.split(";").find((part) => part.trim().startsWith("script-src")) ?? "";
};

describe("the served CSP and the inline script", () => {
  it.each([
    ["a one-line script", "window.a=1;"],
    ["comments, CRLF (hashed as LF) and surrounding newlines", "\n  // theme\r\n  window.a=1;\n"],
    ["non-ASCII text", "window.a='العربية';"],
  ])("the script-src carries the hash of the exact script bytes: %s", async (_name, script) => {
    const scriptSrc = await scriptSrcOf(webRootWith(shellWith(script)));
    // The HTML parser turns CRLF into LF before the browser hashes the text, so the expected hash does the same.
    expect(scriptSrc).toContain(sha256(script.replace(/\r\n?/g, "\n")));
    expect(scriptSrc).not.toContain("unsafe-inline");
    expect(scriptSrc).not.toContain("unsafe-eval");
  });

  it("a changed script gets the new hash and the old one is gone", async () => {
    const before = await scriptSrcOf(webRootWith(shellWith("window.a=1;")));
    const after = await scriptSrcOf(webRootWith(shellWith("window.a=2;")));
    expect(after).toContain(sha256("window.a=2;"));
    expect(after).not.toContain(sha256("window.a=1;"));
    expect(before).toContain(sha256("window.a=1;"));
  });

  it.each([
    ["no inline script", webRootWith(shellWith())],
    ["two inline scripts", webRootWith(shellWith("window.a=1;", "window.b=2;"))],
    ["no index.html", webRootWith(null)],
  ])("refuses to start with %s and names the variable", (_name, webRoot) => {
    expect(() => newApp({ webRoot })).toThrow(/SHOUTORY_WEB_ROOT/);
  });

  // The shell is read once at start; a build replaced under the running process is never served with a hash
  // that no longer matches it.
  it.each(["/", "/index.html", "/calendar"])("serves the shell read at start for %s", async (path) => {
    const webRoot = webRootWith(shellWith("window.a=1;"));
    const app = newApp({ webRoot });
    writeFileSync(join(webRoot, "index.html"), shellWith("window.a=2;"));
    const response = await app.request(path, {}, { incoming: { socket: { remoteAddress: "192.0.2.1" } } });
    expect(await response.text()).toContain("window.a=1;");
    const csp = response.headers.get("content-security-policy") ?? "";
    expect(csp).toContain(sha256("window.a=1;"));
  });

  it("unset webRoot registers no static route: a page path is the 404 envelope", async () => {
    const response = await newApp().request(
      "/calendar",
      {},
      { incoming: { socket: { remoteAddress: "192.0.2.1" } } },
    );
    expect(response.status).toBe(404);
    expect(((await response.json()) as { error: { code: string } }).error.code).toBe("not_found");
  });
});
