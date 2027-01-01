import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const catalog = (locale: string) => {
  const text = readFileSync(join(import.meta.dirname, "..", "messages", `${locale}.po`), "utf8");
  return new Map(
    [...text.matchAll(/^msgid "(.+)"\r?\nmsgstr "(.*)"$/gm)].map(([, id, words]) => [id, words ?? ""]),
  );
};
// Claude's own screens name their settings in English, so those words are quoted as they stand.
const QUOTED = ["connect.steps.claude_team"];

describe("the Arabic words of the evergreen screen", () => {
  // Each reads as Arabic says it: one post of several is named as such, and a pool is deleted, not "forgotten".
  it.each([
    ["evergreen.status.channel_not_in_queue", "إحدى قنوات أحد المنشورات"],
    ["evergreen.status.channel_not_connected", "إحدى قنوات أحد المنشورات"],
    ["evergreen.status.item_unusable", "تعذّر نسخ أحد منشورات المجموعة"],
    ["evergreen.status.within_gap", "ينقضي الفاصل"],
    ["evergreen.delete.impact", "تُحذف المجموعة"],
    ["evergreen.refused.copy", "من إنشاء مجموعة"],
  ])("%s", (id, words) => {
    expect(catalog("ar").get(id)).toContain(words);
  });
});

describe("one Arabic word for one thing", () => {
  it("says organization the same way in every message", () => {
    const arabic = catalog("ar");
    const other = [...catalog("en")]
      .filter(([id, words]) => /organi[sz]ation/i.test(words) && !QUOTED.includes(id ?? ""))
      .filter(([id]) => !/مؤسس/.test(arabic.get(id) ?? ""));
    expect(other.map(([id]) => id)).toEqual([]);
  });
});
