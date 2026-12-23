import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { json, removeDirectory, temporaryDirectory } from "../../test/support/fakes.js";
import { runSignedIn } from "../../test/support/signed-in.js";
import { workspace } from "../../test/support/terminal.js";

let home = "";
beforeEach(async () => {
  home = await temporaryDirectory();
});
afterEach(() => removeDirectory(home));

const id = (n: number) => `01980000-0000-7000-8000-00000000000${n}`;
const channel = id(4);
const posts = `/api/v1/workspaces/${workspace}/posts`;
const body = { draft: { variants: [{ channel_id: channel, post_type: "text", text: "From a file" }] } };

const verdict = (valid: boolean) => () => {
  const issues = valid
    ? []
    : [{ code: "text_too_long", field: "text", limit: 280, actual: 300, fix_hint: "Shorten \u001bit." }];
  return json({ data: { valid, channels: [{ channel_id: channel, valid, issues, counts: {} }] } });
};
const created = () => json({ data: { id: id(2), version_id: id(3), state: "draft" } }, 201);

async function fileOf(text: string) {
  const path = join(home, "draft.json");
  await writeFile(path, text);
  return path;
}
const run = (argv: string[], valid = true) =>
  runSignedIn(home, argv, {
    [`POST ${posts}/validate`]: verdict(valid),
    [`POST ${posts}`]: created,
  });

describe("posts validate", () => {
  it("exits 0 for a valid draft and sends what the flags describe, saving nothing", async () => {
    const done = await run(["posts", "validate", "--channel", channel, "--text", "Hello"]);
    expect([done.exit, done.calls]).toEqual([0, expect.arrayContaining([`POST ${posts}/validate`])]);
    expect(done.calls).not.toContain(`POST ${posts}`);
    expect(JSON.parse(done.requests.at(-1)?.body ?? "").draft.variants[0].text).toBe("Hello");
    expect(done.written.stdout).toContain("The draft is valid.");
  });

  it("exits 6 for an invalid draft and says what is wrong on which channel", async () => {
    const done = await run(["posts", "validate", "--channel", channel, "--text", "Long"], false);
    expect(done.exit).toBe(6);
    expect(done.written.stdout).toContain(
      `channel ${channel}: text_too_long (text, 300 of 280): Shorten it.`,
    );
    expect(done.written.stdout).not.toContain("\u001b");
  });

  it("keeps the verdict in --json for an invalid draft", async () => {
    const done = await run(
      ["posts", "validate", "--file", await fileOf(JSON.stringify(body)), "--json"],
      false,
    );
    expect([done.exit, JSON.parse(done.written.stdout).valid]).toEqual([6, false]);
  });
});

describe("a draft from a file", () => {
  it.each(["create", "validate"])("posts %s sends the file's request body as it stands", async (verb) => {
    const done = await run(["posts", verb, "--file", await fileOf(JSON.stringify(body))]);
    expect([done.exit, JSON.parse(done.requests.at(-1)?.body ?? "null")]).toEqual([0, body]);
  });

  it.each([
    ["a file over 4 MiB", `{"draft":{"variants":[]},"pad":"${"a".repeat(4 * 1024 * 1024)}"}`, "4 MiB"],
    ["a file that is not a request body", '{"variants":[]}', "draft.variants"],
    ["a file that is not JSON", "not json", "not JSON"],
  ])("sends nothing for %s", async (_name, text, words) => {
    const done = await run(["posts", "create", "--file", await fileOf(text)]);
    expect([done.exit, done.requests]).toEqual([6, []]);
    expect(done.written.stderr).toContain(words);
  });

  it("refuses --file beside the flags that describe a draft", async () => {
    const done = await run(["posts", "create", "--file", "a.json", "--text", "x"]);
    expect([done.exit, done.requests]).toEqual([2, []]);
    expect(done.written.stderr).toContain("give it alone");
  });
});
