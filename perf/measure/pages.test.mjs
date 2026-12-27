import { strict as assert } from "node:assert";
import { test } from "node:test";
import { notReached, notReachedRows, passwordStep, shardOf } from "./pages.mjs";
import { LOCALES, VIEWPORTS } from "./web.mjs";

test("a job's shard names one language and one width, and no shard is all of them", () => {
  assert.deepEqual(shardOf("all"), { locales: LOCALES, viewports: VIEWPORTS });
  assert.deepEqual(shardOf("ar-1440"), { locales: ["ar"], viewports: [VIEWPORTS[1]] });
  for (const wrong of ["", "fr-390", "en-500", "en"])
    assert.throws(() => shardOf(wrong), /shard/, JSON.stringify(wrong));
});

test("a cut job names every screen it did not reach, and a screen that failed to open was reached", () => {
  const screens = [{ id: "sign-in" }, { id: "mfa" }];
  const rows = [
    { screen: "sign-in", viewport: "390", locale: "en", lcp: 100 },
    { screen: "mfa", viewport: "390", locale: "en", error: "no element" },
    { screen: "sign-in", viewport: "1440", locale: "en", lcp: 100 },
  ];
  const whole = { locales: ["en"], viewports: VIEWPORTS };
  assert.deepEqual(notReached(screens, rows, whole), [{ screen: "mfa", viewport: "1440", locale: "en" }]);
  assert.deepEqual(notReachedRows(notReached(screens, rows, whole)), [
    { name: "web mfa 1440 en not reached", value: null, pass: false },
  ]);
});

const answering = (body) => {
  const sent = [];
  const post = async (url, options) => {
    sent.push({ url, ...options });
    return { status: () => 200, json: async () => body };
  };
  return { sent, page: { request: { post } } };
};
const who = { origin: "https://app.example.test", email: "second@example.test", password: "second-step-1" };

test("the second step's screen is opened behind a password step made in the page's own context", async () => {
  const { sent, page } = answering({ twoFactorRedirect: true });
  await passwordStep(page, who);
  assert.deepEqual(sent, [
    {
      url: "https://app.example.test/api/auth/sign-in/email",
      data: { email: who.email, password: who.password },
      // Without the web client's header the API refuses the request as forged.
      headers: { origin: who.origin, "x-shoutory-client": "web" },
    },
  ]);
});

test("a password step that asks for no second step is an error, not a measured page", async () => {
  const { page } = answering({ token: "x" });
  await assert.rejects(passwordStep(page, who), /second step.*200/);
});
