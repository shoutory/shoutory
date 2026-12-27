import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { afterAll, describe, expect, it } from "vitest";
import { catalogAddresses, writeCompressedCopies, writeEntryGraph } from "../../vite.config";

const dir = mkdtempSync(join(tmpdir(), "web-precompress-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("the compressed copies of the build", () => {
  it("writes a brotli and a gzip copy of a text file over 1 KB that decode to the original, and none for a small file, the page shell or an image", () => {
    mkdirSync(join(dir, "assets"));
    const big = `export const text = "${"compress-me-".repeat(200)}";`;
    writeFileSync(join(dir, "assets", "big.js"), big);
    writeFileSync(join(dir, "assets", "small.js"), "x".repeat(500));
    writeFileSync(join(dir, "assets", "style.css"), big);
    writeFileSync(join(dir, "assets", "font.woff2"), big);
    writeFileSync(join(dir, "index.html"), big);
    writeCompressedCopies(dir);
    const made = readdirSync(dir, { recursive: true }).map(String).sort();
    expect(made.map((name) => name.replaceAll("\\", "/"))).toEqual([
      "assets",
      "assets/big.js",
      "assets/big.js.br",
      "assets/big.js.gz",
      "assets/font.woff2",
      "assets/small.js",
      "assets/style.css",
      "assets/style.css.br",
      "assets/style.css.gz",
      "index.html",
    ]);
    expect(brotliDecompressSync(readFileSync(join(dir, "assets", "big.js.br"))).toString("utf8")).toBe(big);
    expect(gunzipSync(readFileSync(join(dir, "assets", "big.js.gz"))).toString("utf8")).toBe(big);
  });
});

describe("the entry graph file of the build", () => {
  it("joins the scripts and preloads the page shell names, once each, and leaves out the chunks it does not name", () => {
    const site = join(dir, "graph");
    mkdirSync(join(site, "assets"), { recursive: true });
    for (const name of ["entry-a", "shared-b", "page-c"])
      writeFileSync(join(site, "assets", `${name}.js`), `// ${name}`);
    writeFileSync(
      join(site, "index.html"),
      '<script type="module" src="/assets/entry-a.js"></script><link rel="modulepreload" href="/assets/shared-b.js"><link rel="modulepreload" href="/assets/shared-b.js"><link rel="stylesheet" href="/assets/x.css">',
    );
    const target = join(dir, "budget", "entry-graph.js");
    writeEntryGraph(site, target);
    expect(readFileSync(target, "utf8")).toBe("// entry-a\n// shared-b");
  });
});

describe("the catalog addresses of the build", () => {
  it("names the built file of each language's catalog, and nothing else", () => {
    const chunk = (fileName: string, facadeModuleId: string | null) => ({
      type: "chunk" as const,
      fileName,
      facadeModuleId,
    });
    const bundle = {
      a: chunk("assets/en-a1.js", "/repo/apps/web/src/messages/en.po"),
      b: chunk("assets/ar-b2.js", "C:\\repo\\apps\\web\\src\\messages\\ar.po"),
      c: chunk("assets/en-c3.js", "/repo/packages/core/src/reasons/en.ts"),
      d: chunk("assets/shared-d4.js", null),
    };
    expect(catalogAddresses(bundle)).toEqual({ en: "/assets/en-a1.js", ar: "/assets/ar-b2.js" });
  });
});
