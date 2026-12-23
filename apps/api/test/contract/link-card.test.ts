import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { gzipSync } from "node:zlib";
import { egressFetch } from "@shoutory/provider-sdk/egress";
import { createOperatorPolicy } from "@shoutory/provider-sdk/egress/policy";
import { listenLoopback } from "@shoutory/provider-sdk/loopback";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type CardEgress, readLinkCard } from "../../src/feeds/card.js";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);
const MIB = 1024 * 1024;

interface Page {
  readonly status?: number;
  readonly headers?: Record<string, string>;
  readonly body?: string | Buffer;
}

let server: Server;
let port = 0;
let pages: Record<string, Page> = {};
let hits: { path: string; encoding: string | undefined }[] = [];
let asked: string[] = [];

function serve(request: IncomingMessage, response: ServerResponse): void {
  const path = request.url ?? "/";
  hits.push({ path, encoding: request.headers["accept-encoding"] as string | undefined });
  const page = pages[path] ?? { status: 404 };
  response.writeHead(page.status ?? 200, { "content-type": "text/html; charset=utf-8", ...page.headers });
  response.end(page.body ?? "");
}

beforeEach(async () => {
  pages = {};
  hits = [];
  asked = [];
  server = createServer(serve);
  port = await listenLoopback(server, "127.0.0.1");
});
afterEach(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

// `page.test` is the local server; `inside.test` answers a private address, which the operator list leaves out.
const egress: CardEgress = (request) => {
  asked.push(request.url);
  const lookup = async (host: string) => [
    { address: host === "inside.test" ? "10.0.0.5" : "127.0.0.1", family: 4 as const },
  ];
  const operator = createOperatorPolicy({
    allowCidrs: ["127.0.0.0/8"],
    ports: [port],
    schemes: ["http:"],
    lookup,
  });
  return egressFetch(request, { request: { kind: "user_url" }, operator });
};

const at = (path: string, host = "page.test") => `http://${host}:${port}${path}`;
const head = (image = "/pic.png") =>
  `<html><head><meta property="og:title" content="A title"><meta property="og:description" content="About it">` +
  `<meta property="og:image" content="${image}"></head>`;
const read = (path: string) => readLinkCard(at(path), egress);
const words = { title: "A title", description: "About it" };
const card = { ...words, image: { bytes: PNG, mime: "image/png" } };

describe("a page gives its card", () => {
  it.each([
    ["a small page", "</html>"],
    ["a page over 1 MiB, from the tags in its head", `<body>${"x".repeat(2 * MIB)}</body></html>`],
  ])("%s", async (_name, rest) => {
    pages = { "/page": { body: head() + rest }, "/pic.png": { body: PNG } };
    expect(await read("/page")).toEqual({ uri: at("/page"), ...card });
    expect(hits.map((hit) => hit.encoding)).toEqual(["identity", "identity"]);
  });

  it("with a relative image read from the final address and the typed link kept", async () => {
    pages = {
      "/short": { status: 302, headers: { location: "/dir/page" } },
      "/dir/page": { body: head("pic.png") },
      "/dir/pic.png": { body: PNG },
    };
    expect(await read("/short")).toEqual({ uri: at("/short"), ...card });
  });

  it("with the page's own title and plain text where it states no other", async () => {
    const body = `<!-- <title>no</title> --><head><script>"<title>no</title>"</script>
      <TITLE> Fish &amp;
      chips &#x263a; </TITLE><meta name=description content='a &lt;b>'></head>`;
    pages = { "/page": { body } };
    expect(await read("/page")).toEqual({
      uri: at("/page"),
      title: "Fish & chips \u263a",
      description: "a <b>",
    });
  });

  it("with bounded text from hostile markup", async () => {
    const long = `<meta property="og:title" content="${"t".repeat(100_000)}">`;
    pages = { "/page": { body: `<head>${long}${"<meta ".repeat(100_000)}` } };
    const found = await read("/page");
    expect(found?.title.startsWith("ttt")).toBe(true);
    expect(found?.title.length).toBeLessThanOrEqual(3000);
  });

  it("with text the database takes where the page names half a character", async () => {
    pages = { "/page": { body: `<head><title>a &#xD800; b</title></head>` } };
    expect((await read("/page"))?.title.isWellFormed()).toBe(true);
  });

  // [why the image is left out, the image named, what is served at it]
  it.each([
    ["an image over the byte limit", "/pic.png", { body: Buffer.concat([PNG, Buffer.alloc(20 * MIB)]) }],
    ["an image that is not an image", "/pic.png", { body: "<html></html>" }],
    ["an image on a private address", "http://inside.test/pic.png", { body: PNG }],
  ])("without %s", async (_name, image, served) => {
    pages = { "/page": { body: head(image) }, "/pic.png": served };
    expect(await read("/page")).toEqual({ uri: at("/page"), ...words });
  });
});

describe("a link that gives no card", () => {
  it.each([
    ["a private address", "inside.test"],
    ["a metadata address", "169.254.169.254"],
  ])("%s is asked of the egress client, which reaches nothing", async (_name, host) => {
    expect(await readLinkCard(at("/page", host), egress)).toBeNull();
    expect(asked).toEqual([at("/page", host)]);
    expect(hits).toEqual([]);
  });

  // [what is served, the paths the reader got as far as]
  it.each([
    [
      "a redirect to a metadata address",
      { "/page": { status: 302, headers: { location: "http://169.254.169.254/latest" } } },
      ["/page"],
    ],
    [
      "an answer that is not HTML",
      { "/page": { headers: { "content-type": "application/pdf" }, body: head() } },
      ["/page"],
    ],
    [
      "a body encoded although none was asked for",
      { "/page": { headers: { "content-encoding": "gzip" }, body: gzipSync(head()) } },
      ["/page"],
    ],
    ["a page with no title", { "/page": { body: "<head></head>" } }, ["/page"]],
  ])("%s", async (_name, served, reached) => {
    pages = served;
    expect(await read("/page")).toBeNull();
    expect(hits.map((hit) => hit.path)).toEqual(reached);
  });
});
