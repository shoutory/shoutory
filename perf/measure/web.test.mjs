import { strict as assert } from "node:assert";
import { test } from "node:test";
import { DESKTOP_PROFILE, MOBILE_PROFILE, VIEWPORTS } from "./web.mjs";

test("the 1440 viewport is measured on the desktop profile and the 390 viewport on the slow mobile one", () => {
  const profileOf = (name) => VIEWPORTS.find((one) => one.name === name)?.profile;
  assert.deepEqual(profileOf("1440"), { cpuSlowdown: 1, latencyMs: 40, downKbps: 10240, upKbps: 10240 });
  assert.deepEqual(profileOf("390"), { cpuSlowdown: 4, latencyMs: 150, downKbps: 1600, upKbps: 750 });
  assert.notDeepEqual(DESKTOP_PROFILE, MOBILE_PROFILE);
});
