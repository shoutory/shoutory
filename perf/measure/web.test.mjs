import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { DESKTOP_PROFILE, MOBILE_PROFILE, VIEWPORTS, webRows } from "./web.mjs";

// The e2e helpers import TypeScript without an extension, which the baseline helpers' loader hook resolves.
await import("../baseline/api-latency.mjs");
const { newAccount } = await import("../../e2e/support/journey.ts");

// The sign-up form's address field refuses what is not an address before any request is sent, so a label with a space made
// an account whose email the form would not submit.
test("every account the measurement signs up through the screens has an address the sign-up form accepts", () => {
  const source = readFileSync(new URL("./run.mjs", import.meta.url), "utf8");
  const labels = [...source.matchAll(/uiAccount\("([^"]+)"\)/g)].map((one) => one[1]);
  assert.ok(labels.length >= 2, "the labels are found in the source");
  for (const label of labels) {
    assert.match(newAccount(label).email, /^[\w.+-]+@[\w-]+\.[a-z]+$/, `the address made from "${label}"`);
  }
});

const measured = (screen, lcp, inp = 10, cls = 0) => ({
  screen,
  viewport: "390",
  locale: "en",
  lcp,
  inp,
  cls,
});

test("web rows: each vital's row names the worst screen, and a failed screen is a failed row with its error", () => {
  const rows = webRows([
    measured("calendar", 2000),
    measured("billing", 3100),
    {
      screen: "providers-configured",
      viewport: "390",
      locale: "en",
      error: "waiting for social-state-google",
    },
  ]);
  const byName = Object.fromEntries(rows.map((one) => [one.name, one]));
  assert.deepEqual(
    {
      value: byName["web lcp worst screen (billing 390 en)"]?.value,
      pass: byName["web lcp worst screen (billing 390 en)"]?.pass,
    },
    { value: 3100, pass: false },
  );
  const failed = byName["web providers-configured 390 en failed"];
  assert.equal(failed.pass, false);
  assert.equal(failed.value, null);
  assert.match(failed.note, /social-state-google/);
});

test("web rows: with no screen measured every vital is a miss with no value, never a pass", () => {
  const rows = webRows([]);
  assert.deepEqual(
    rows.map((one) => [one.name, one.value, one.pass]),
    [
      ["web lcp worst screen", null, false],
      ["web inp worst screen", null, false],
      ["web cls worst screen", null, false],
    ],
  );
});

test("the 1440 viewport is measured on the desktop profile and the 390 viewport on the slow mobile one", () => {
  const profileOf = (name) => VIEWPORTS.find((one) => one.name === name)?.profile;
  assert.deepEqual(profileOf("1440"), { cpuSlowdown: 1, latencyMs: 40, downKbps: 10240, upKbps: 10240 });
  assert.deepEqual(profileOf("390"), { cpuSlowdown: 4, latencyMs: 150, downKbps: 1600, upKbps: 750 });
  assert.notDeepEqual(DESKTOP_PROFILE, MOBILE_PROFILE);
});
