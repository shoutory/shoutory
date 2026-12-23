import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { json, removeDirectory, temporaryDirectory } from "../../test/support/fakes.js";
import { runSignedIn } from "../../test/support/signed-in.js";
import { workspace } from "../../test/support/terminal.js";

let home = "";
beforeEach(async () => {
  home = await temporaryDirectory();
});
afterEach(() => removeDirectory(home));

const post = "01980000-0000-7000-8000-000000000002";
const path = `POST /api/v1/workspaces/${workspace}/posts/${post}/unschedule`;

describe("posts unschedule", () => {
  it("takes the post off the schedule under an idempotency key and says what it is now", async () => {
    const routes = { [path]: () => json({ data: { post_id: post, variant_ids: [], state: "draft" } }) };
    const run = await runSignedIn(home, ["posts", "unschedule", post], routes);
    const sent = run.requests.find((one) => one.method === "POST");
    expect([run.exit, sent?.headers.has("idempotency-key"), sent?.body]).toEqual([0, true, "{}"]);
    expect(run.written.stdout).toBe(`Post ${post} is off the schedule; it is now draft.\n`);
  });
});
