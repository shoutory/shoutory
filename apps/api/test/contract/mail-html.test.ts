import { describe, expect, it } from "vitest";
// @ts-expect-error the build script is plain JavaScript with no declaration file
import { buildHtml, committed } from "../../scripts/build-mail-html.mjs";

// The HTML of every template is built from the template's own text by the build script and committed. A build that gives
// anything other than the committed file means the file is stale: run `node scripts/build-mail-html.mjs --write`.
describe("the committed HTML of the mail templates", () => {
  it("is what a fresh build gives", () => {
    expect(buildHtml()).toBe(committed());
  });
});
