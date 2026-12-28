import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { json, removeDirectory, temporaryDirectory } from "../../test/support/fakes.js";
import { runSignedIn } from "../../test/support/signed-in.js";
import { workspace } from "../../test/support/terminal.js";

let home = "";
beforeEach(async () => {
  home = await temporaryDirectory();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await removeDirectory(home);
});

const id = "01980000-0000-7000-8000-000000000005";
const base = `/api/v1/workspaces/${workspace}/media`;
const link = "https://files.example.test/a.png?sig=canary-7";
const answered = (duplicate: boolean) => () => json({ data: { id, duplicate } }, 201);
const state =
  (name: string, reject_reason: string | null = null) =>
  () =>
    json({ data: { id, mime: "image/png", state: name, reject_reason } });

const run = (url: string, routes: Parameters<typeof runSignedIn>[2]) =>
  runSignedIn(home, ["media", "import", url], routes);
const ready = { [`POST ${base}/import`]: answered(false), [`GET ${base}/${id}`]: state("ready") };

describe("media import", () => {
  it("has the server fetch the address, waits for the file and prints its id", async () => {
    const done = await run(link, ready);
    expect([done.exit, done.written.stdout.trim()]).toEqual([0, `Imported ${id}`]);
    const [sent] = done.requests.filter((one) => one.method === "POST");
    expect(JSON.parse(sent?.body ?? "")).toEqual({ url: link });
    expect(sent?.headers.has("idempotency-key")).toBe(true);
    expect(done.calls.at(-1)).toBe(`GET ${base}/${id}`);
  });

  it("waits longer for the server's answer than the server takes to fetch", async () => {
    const limit = vi.spyOn(AbortSignal, "timeout");
    await run(link, ready);
    expect(Math.max(...limit.mock.calls.map(([ms]) => ms))).toBeGreaterThan(60_000);
  });

  it("says the workspace already had the file, and waits for nothing", async () => {
    const done = await run(link, { [`POST ${base}/import`]: answered(true) });
    expect([done.exit, done.written.stdout]).toEqual([0, expect.stringContaining("already had this file")]);
  });

  it("exits 6 with the reason when the file is rejected", async () => {
    const routes = { ...ready, [`GET ${base}/${id}`]: state("rejected", "unsupported_type") };
    const done = await run(link, routes);
    const why = "the file was rejected: this file type is not supported";
    expect([done.exit, done.written.stderr]).toEqual([6, expect.stringContaining(why)]);
    expect(done.written.stdout).not.toContain("Imported");
  });

  it.each([
    ["address_not_allowed", "Use a public address"],
    ["fetch_failed", "Check that the address opens"],
    ["unsupported_type", "an image or a video"],
  ])("says the way out of %s without repeating the address", async (reason, words) => {
    const error = { code: "invalid_request", message: "It is not valid.", details: { reason } };
    const done = await run(link, { [`POST ${base}/import`]: () => json({ error }, 400) });
    expect([done.exit, done.written.stderr]).toEqual([6, expect.stringContaining(words)]);
    expect(done.written.stderr).not.toContain("canary-7");
  });

  it.each(["http://files.example.test/a.png", "a.png", "file:///etc/hosts"])(
    "refuses %s and sends nothing",
    async (url) => {
      const done = await run(url, {});
      expect([done.exit, done.requests]).toEqual([2, []]);
      expect(done.written.stderr).toContain("https");
    },
  );
});
