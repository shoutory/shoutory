import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { basename, extname, join, resolve, sep } from "node:path";
import { brotliCompressSync, gzipSync, constants as zlibConstants } from "node:zlib";
import { ConfigError } from "@shoutory/core/config";
import type { Context } from "hono";
import { z } from "zod";
import { Refusal } from "../errors/refusal.js";
import { type App, type AppEnv, defineRoute } from "../http/define-route.js";

const TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
  ".map": "application/json",
};
const IMMUTABLE = "public, max-age=31536000, immutable";
// The shell is the page the emailed links open (their token sits in the fragment): it is never stored.
const SHELL_CACHE = "no-store";
const cacheOf = (file: string): string => (basename(file) === "index.html" ? SHELL_CACHE : "no-cache");
// Hashed build assets are the only immutable files; the shell must be revalidated so a release is seen.
const ASSET_DIR = "assets";
const API_PREFIX = "api";

function segmentsOf(url: string): string[] | null {
  let path: string;
  try {
    path = decodeURIComponent(new URL(url).pathname);
  } catch (error) {
    if (error instanceof URIError) return null;
    throw error;
  }
  // A colon names an NTFS alternate data stream (`index.html::$DATA`) or a drive on Windows; no build file has one.
  if (path.includes("\0") || path.includes("\\") || path.includes(":")) return null;
  const segments = path.split("/").filter((segment) => segment !== "" && segment !== ".");
  return segments.includes("..") ? null : segments;
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT" || (error as { code?: string }).code === "ENOTDIR") {
      return false;
    }
    throw error;
  }
}

// The build writes a `.br` and a `.gz` beside each of these; the server order is the order of preference.
const COMPRESSIBLE = new Set([".js", ".css", ".html", ".svg", ".json"]);
const ENCODINGS = [
  { name: "br", suffix: ".br" },
  { name: "gzip", suffix: ".gz" },
] as const;
const WEIGHT = /^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/;
const GZIP_LEVEL = 9;
const BROTLI_QUALITY = 11;

// The weight of one Accept-Encoding entry: 1 when none is given, undefined when it is malformed (the entry is ignored).
function weightOf(params: string[]): number | undefined {
  const given = params.find((param) => /^q=/i.test(param));
  if (given === undefined) return 1;
  const value = given.slice(2);
  return WEIGHT.test(value) ? Number(value) : undefined;
}

// The encodings the browser accepts, in the server's order. A plain file is always acceptable, so it is never listed.
function acceptedEncodings(header: string | undefined): (typeof ENCODINGS)[number][] {
  const weights = new Map<string, number>();
  for (const entry of (header ?? "").split(",")) {
    const [token = "", ...params] = entry.split(";").map((part) => part.trim());
    const weight = weightOf(params);
    const name = token.toLowerCase();
    if (name !== "" && weight !== undefined && !weights.has(name)) weights.set(name, weight);
  }
  return ENCODINGS.filter((encoding) => (weights.get(encoding.name) ?? weights.get("*") ?? 0) > 0);
}

async function readCopy(path: string): Promise<Buffer | null> {
  try {
    return await readFile(path);
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return null;
    throw error;
  }
}

async function serve(file: string, cache: string, acceptEncoding: string | undefined): Promise<Response> {
  const type = TYPES[extname(file).toLowerCase()] ?? "application/octet-stream";
  const headers: Record<string, string> = { "Content-Type": type, "Cache-Control": cache };
  if (!COMPRESSIBLE.has(extname(file).toLowerCase())) return new Response(await readFile(file), { headers });
  headers.Vary = "Accept-Encoding";
  for (const encoding of acceptedEncodings(acceptEncoding)) {
    const copy = await readCopy(file + encoding.suffix);
    if (copy) return new Response(copy, { headers: { ...headers, "Content-Encoding": encoding.name } });
  }
  return new Response(await readFile(file), { headers });
}

// The shell is compressed once at start; a request only picks a copy.
function shellResponder(html: string) {
  const plain = Buffer.from(html, "utf8");
  const copies = {
    br: brotliCompressSync(plain, {
      params: {
        [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
        [zlibConstants.BROTLI_PARAM_QUALITY]: BROTLI_QUALITY,
        [zlibConstants.BROTLI_PARAM_SIZE_HINT]: plain.length,
      },
    }),
    gzip: gzipSync(plain, { level: GZIP_LEVEL }),
  };
  return (acceptEncoding: string | undefined): Response => {
    const headers: Record<string, string> = {
      "Content-Type": TYPES[".html"] ?? "",
      "Cache-Control": SHELL_CACHE,
      Vary: "Accept-Encoding",
      // A header, not a robots.txt rule: a crawler that is kept out never reads it.
      "X-Robots-Tag": "noindex",
    };
    const chosen = acceptedEncodings(acceptEncoding)[0];
    if (!chosen) return new Response(plain, { headers });
    return new Response(copies[chosen.name], { headers: { ...headers, "Content-Encoding": chosen.name } });
  };
}

function locate(base: string, url: string): { segments: string[]; file: string } {
  const segments = segmentsOf(url);
  if (!segments) throw new Refusal("validation_failed", "the path is not allowed");
  // The api prefix is checked before any file lookup: no file of the build folder answers under it.
  if (segments[0] === API_PREFIX) throw new Refusal("not_found", "no such file");
  const file = resolve(join(base, ...segments));
  if (file !== base && !file.startsWith(base + sep))
    throw new Refusal("validation_failed", "outside the root");
  return { segments, file };
}

// Never the shell: an asset, what a client asks for to learn about this server, and a path with a file extension.
const NEVER_SHELL: ReadonlySet<string | undefined> = new Set([ASSET_DIR, ".well-known"]);

// A missing asset, an API path or a path with a file extension is a 404, never the shell.
function handler(root: string, shell: string | undefined) {
  const base = resolve(root);
  const indexFile = join(base, "index.html");
  // The app passes the shell it read at start; a bare registration reads and compresses it on the first request.
  let responder: ((acceptEncoding: string | undefined) => Response) | undefined;
  const shellResponse = (acceptEncoding: string | undefined) => {
    responder ??= shellResponder(shell ?? readShell(root));
    return responder(acceptEncoding);
  };
  return async ({ c }: { c: Context<AppEnv> }): Promise<Response> => {
    const accept = c.req.header("accept-encoding");
    const { segments, file } = locate(base, c.req.url);
    if (file === indexFile) return shellResponse(accept);
    // The compressed copies are only ever sent as the encoding of their own file.
    const lowered = file.toLowerCase();
    const isCopy = ENCODINGS.some((encoding) => lowered.endsWith(encoding.suffix));
    if (!isCopy && segments.length > 0 && (await isFile(file))) {
      return serve(file, segments[0] === ASSET_DIR ? IMMUTABLE : cacheOf(file), accept);
    }
    if (NEVER_SHELL.has(segments[0]) || extname(file) !== "") throw new Refusal("not_found", "no such file");
    return shellResponse(accept);
  };
}

// Read once at start: the page is hashed and served from this copy, never read again.
export function readShell(webRoot: string): string {
  try {
    return readFileSync(join(resolve(webRoot), "index.html"), "utf8");
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") {
      throw new ConfigError("SHOUTORY_WEB_ROOT", "SHOUTORY_WEB_ROOT holds no index.html");
    }
    throw error;
  }
}

// The browser hashes the script's text after the HTML parser has turned CRLF and lone CR into LF, so the same
// normalization is applied here. Anything but exactly one inline script refuses the start: the page would otherwise be
// blocked, or an unhashed script would need `unsafe-inline`.
export function inlineScriptSource(html: string): string {
  const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)]
    .filter(([, attributes]) => !/\ssrc\s*=/.test(attributes ?? ""))
    .map(([, , text]) => (text ?? "").replace(/\r\n?/g, "\n"));
  if (scripts.length !== 1) {
    throw new ConfigError(
      "SHOUTORY_WEB_ROOT",
      `SHOUTORY_WEB_ROOT index.html must hold exactly one inline script, found ${scripts.length}`,
    );
  }
  return `'sha256-${createHash("sha256")
    .update(scripts[0] ?? "", "utf8")
    .digest("base64")}'`;
}

export function registerStatic(app: App, root: string, shell?: string): void {
  // The static route ignores the query (a campaign tag on the shell must not fail), so it is the one loose schema.
  defineRoute(app, {
    method: "get",
    path: "/*",
    policy: "public",
    access: "none",
    query: z.looseObject({}),
    looseQuery: true,
    handler: handler(root, shell),
  });
}
