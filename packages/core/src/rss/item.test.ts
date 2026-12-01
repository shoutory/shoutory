import { describe, expect, it } from "vitest";
import { cleanTitle, itemKey, normalizeLink, snapshotOfItem } from "./item.js";

describe("itemKey", () => {
  const hex = (key: Buffer | null) => key?.toString("hex") ?? null;

  it("is the same for the same guid, whatever the other fields say", () => {
    const one = itemKey({ guid: "g-1", link: "https://a.example/1", title: "One", publishedAt: 1 });
    const two = itemKey({ guid: "g-1", link: "https://a.example/2", title: "Two", publishedAt: 2 });
    expect(hex(one)).toBe(hex(two));
    expect(one?.length).toBe(32);
  });

  it("falls back to the link, then to the title with its date", () => {
    const byLink = itemKey({ guid: null, link: "https://a.example/1", title: "One", publishedAt: 1 });
    const sameLink = itemKey({ guid: null, link: "https://a.example/1", title: "Other", publishedAt: 9 });
    const byTitle = itemKey({ guid: null, link: null, title: "One", publishedAt: 1 });
    const laterTitle = itemKey({ guid: null, link: null, title: "One", publishedAt: 2 });
    expect(hex(byLink)).toBe(hex(sameLink));
    expect(hex(byTitle)).not.toBe(hex(laterTitle));
    expect(hex(byLink)).not.toBe(hex(byTitle));
  });

  it("never gives a guid and a link of the same text one key", () => {
    const asGuid = itemKey({ guid: "https://a.example/1", link: null, title: "One", publishedAt: null });
    const asLink = itemKey({ guid: null, link: "https://a.example/1", title: "One", publishedAt: null });
    expect(hex(asGuid)).not.toBe(hex(asLink));
  });

  it.each([
    ["no link and no title", { guid: "g-1", link: null, title: null, publishedAt: 1 }],
    ["a blank title and no link", { guid: null, link: null, title: "   ", publishedAt: null }],
  ])("is null for an item with %s, a guid or not", (_what, item) => {
    expect(itemKey(item)).toBeNull();
  });
});

describe("normalizeLink", () => {
  const CASES: [string, string, string | null][] = [
    ["a lower-cased scheme and host", "HTTPS://Example.COM/Path", "https://example.com/Path"],
    ["a dropped fragment", "https://example.com/a#top", "https://example.com/a"],
    [
      "dropped tracking parameters",
      "https://example.com/a?utm_source=x&id=7&fbclid=y",
      "https://example.com/a?id=7",
    ],
    ["a query left with none", "https://example.com/a?utm_medium=x", "https://example.com/a"],
    ["a kept parameter order", "https://example.com/a?b=2&a=1", "https://example.com/a?b=2&a=1"],
    ["a dropped default port", "https://example.com:443/a", "https://example.com/a"],
    ["dropped credentials", "https://user:pass@example.com/a", "https://example.com/a"],
    ["a plain http link", "http://example.com/a", "http://example.com/a"],
    ["a link holding a NUL", "https://example.com/a\u0000b", null],
    ["a link holding a bell character", "https://example.com/a\u0007b", null],
    ["a link whose normal form is over 2048 characters", `https://example.com/${"ü".repeat(400)}`, null],
    ["a scheme that is not web", "javascript:alert(1)", null],
    ["a mailto link", "mailto:a@example.com", null],
    ["a relative link", "/a/b", null],
    ["an empty string", "", null],
  ];
  it.each(CASES)("gives %s", (_what, link, expected) => {
    expect(normalizeLink(link)).toBe(expected);
  });
});

describe("cleanTitle", () => {
  const CASES: [string, string, string | null][] = [
    ["whitespace collapsed", "  One \n\t two  ", "One two"],
    ["control characters removed", "a\u0000b\u0007c", "abc"],
    ["Arabic kept", "عنوان   الخبر", "عنوان الخبر"],
    ["a lone surrogate replaced", "a\ud800b", "a�b"],
    ["only blanks", " \n ", null],
  ];
  it.each(CASES)("gives %s", (_what, raw, expected) => {
    expect(cleanTitle(raw)).toBe(expected);
  });
});

describe("snapshotOfItem", () => {
  const channels = [
    { id: "0198a2b0-0000-7000-8000-000000000001", manifestDigest: "digest-one" },
    { id: "0198a2b0-0000-7000-8000-000000000002", manifestDigest: "digest-two" },
  ];

  it("makes one text variant per channel holding the title and the link, and a stable hash", () => {
    const built = snapshotOfItem({ title: "Big news", link: "https://a.example/1" }, channels);
    expect(built.snapshot.draft.variants.map((v) => [v.channel_id, v.post_type, v.text])).toEqual([
      [channels[0]?.id, "text", "Big news\nhttps://a.example/1"],
      [channels[1]?.id, "text", "Big news\nhttps://a.example/1"],
    ]);
    expect(built.snapshot.resolved.manifestDigest).toEqual({
      [channels[0]?.id ?? ""]: "digest-one",
      [channels[1]?.id ?? ""]: "digest-two",
    });
    expect(built.hash.length).toBe(32);
    expect(snapshotOfItem({ title: "Big news", link: "https://a.example/1" }, channels).hash).toEqual(
      built.hash,
    );
  });

  it("holds only the link when there is no title and only the title when there is no link", () => {
    const text = (item: { title: string | null; link: string | null }) =>
      snapshotOfItem(item, channels).snapshot.draft.variants[0]?.text;
    expect(text({ title: null, link: "https://a.example/1" })).toBe("https://a.example/1");
    expect(text({ title: "Only a title", link: null })).toBe("Only a title");
  });
});
