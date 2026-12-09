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

test("a screen that cannot be opened is a failed row with its error and the next screen is still measured", async () => {
  const { measureScreens } = await import("./web.mjs");
  const screens = [{ id: "broken" }, { id: "fine" }];
  const { rows } = await measureScreens({
    screens,
    runs: 1,
    deadline: Date.now() + 120_000,
    contextFor: () => ({}),
    open: async (screen, page) => {
      if (screen.id === "broken") throw new Error("the element never appeared");
      await page.goto("data:text/html,<!doctype html><title>fine</title><p>fine</p>");
    },
  });
  const of = (id) => rows.filter((one) => one.screen === id);
  assert.equal(of("broken").length, 4, "one failed row for each language and viewport");
  assert.ok(of("broken").every((one) => /never appeared/.test(one.error)));
  assert.equal(of("fine").length, 4, "the screen after it is measured in every combination");
  assert.deepEqual(
    of("fine").map((one) => one.error),
    [undefined, undefined, undefined, undefined],
  );
});

// A button that blocks the page for 400 ms when pressed. The default interaction presses the corner of the page, which is
// not the button, so only a scripted interaction that presses the button can show the slow response.
const BUSY_PAGE =
  '<!doctype html><title>busy</title><button style="margin:200px" onclick="const t=Date.now();while(Date.now()-t<400);">press</button>';

async function inpOf(interact) {
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html" });
    response.end(BUSY_PAGE);
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  try {
    return await measurePage(`http://127.0.0.1:${server.address().port}/`, {
      runs: 1,
      viewport: VIEWPORT,
      interact,
    });
  } finally {
    server.close();
  }
}

test("the LCP names its element and splits its time, so a held picture is seen as load time", async () => {
  const { vitals } = await lcpOf(HELD_MS);
  const [run] = vitals.attribution;
  assert.match(run.lcp.target, /img/);
  assert.match(run.lcp.url, /\/picture\.svg$/);
  assert.ok(run.lcp.resourceLoadDuration > LCP_LIMIT_MS, `load duration ${run.lcp.resourceLoadDuration}`);
  for (const part of ["timeToFirstByte", "resourceLoadDelay", "elementRenderDelay"])
    assert.equal(typeof run.lcp[part], "number", part);
});

// A block that arrives 300 ms after the first paint pushes the paragraph down.
const SHIFTING_PAGE =
  '<!doctype html><title>shift</title><body style="margin:0"><div id="content"><p id="text" style="margin:0">text</p></div><script>setTimeout(() => { const block = document.createElement("div"); block.style.height = "300px"; document.body.prepend(block); }, 300);</script>';

test("the layout shift names the element that moved, when it moved and how much", async () => {
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html" });
    response.end(SHIFTING_PAGE);
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  try {
    const vitals = await measurePage(`http://127.0.0.1:${server.address().port}/`, {
      runs: 1,
      viewport: VIEWPORT,
    });
    const [{ cls }] = vitals.attribution;
    assert.match(cls.largestShiftTarget, /#(content|text)/);
    assert.ok(cls.largestShiftValue > 0, `shift ${cls.largestShiftValue}`);
    assert.ok(cls.largestShiftTime >= 300, `at ${cls.largestShiftTime}`);
  } finally {
    server.close();
  }
});

test("a scripted interaction replaces the default press and its slow response is the INP", async () => {
  const scripted = await inpOf((page) => page.click("button"));
  assert.ok(scripted.inp > 200, `inp ${scripted.inp}`);
  const unscripted = await inpOf(undefined);
  assert.ok(unscripted.inp === null || unscripted.inp <= 200, `inp ${unscripted.inp}`);
});
