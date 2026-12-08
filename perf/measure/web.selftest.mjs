import { strict as assert } from "node:assert";
import { createServer } from "node:http";
import { test } from "node:test";
import { judgeWeb, measurePage } from "./web.mjs";

const LCP_LIMIT_MS = 2500;
const HELD_MS = 3000;
const VIEWPORT = { width: 1440, height: 900 };
// The browser ignores an image with too few bytes per pixel as a candidate for the largest paint, so the picture is padded.
const SQUARE = `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="600"><!--${"x".repeat(40000)}--><rect width="800" height="600"/></svg>`;
const PAGE = '<!doctype html><title>slow</title><img src="/picture.svg" width="800" height="600" alt="">';

// The slow-page proof: the measurement must be able to see a bad page. The one image of the page is held for 3 s, so
// the largest paint cannot come before that.
async function serve(heldMs) {
  const server = createServer((request, response) => {
    if (request.url === "/picture.svg") {
      setTimeout(() => {
        response.writeHead(200, { "content-type": "image/svg+xml" });
        response.end(SQUARE);
      }, heldMs);
      return;
    }
    response.writeHead(200, { "content-type": "text/html" });
    response.end(PAGE);
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  return { url: `http://127.0.0.1:${server.address().port}/`, stop: () => server.close() };
}

async function lcpOf(heldMs) {
  const site = await serve(heldMs);
  try {
    const vitals = await measurePage(site.url, { runs: 1, viewport: VIEWPORT });
    return { vitals, row: judgeWeb(vitals).find((one) => one.name === "lcp") };
  } finally {
    site.stop();
  }
}

test("a page whose only image is held for 3 s reports an LCP over 2.5 s and a miss", async () => {
  const { vitals, row } = await lcpOf(HELD_MS);
  assert.ok(vitals.lcp > LCP_LIMIT_MS, `lcp ${vitals.lcp}`);
  assert.equal(row.pass, false);
});

test("the same page with the image at once reports an LCP under 2.5 s and a pass", async () => {
  const { vitals, row } = await lcpOf(0);
  assert.ok(vitals.lcp < LCP_LIMIT_MS, `lcp ${vitals.lcp}`);
  assert.equal(row.pass, true);
});
