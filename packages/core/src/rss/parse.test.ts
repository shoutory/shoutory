import { describe, expect, it } from "vitest";
import { FEED_PARSE_LIMITS, type ParseResult, parseFeed } from "./parse.js";

const utf8 = (text: string) => new TextEncoder().encode(text);
const rss = (items: string, channel = "") =>
  `<?xml version="1.0"?><rss version="2.0"><channel><title>Site</title>${channel}${items}</channel></rss>`;
const item = (fields: string) => `<item>${fields}</item>`;

function itemsOf(result: ParseResult) {
  if (!result.ok) throw new Error(`refused: ${result.reason}`);
  return result.feed.items;
}

describe("parseFeed mapping", () => {
  it("reads an RSS 2.0 item, Arabic and CDATA included, and ignores the description", () => {
    const feed = rss(
      item(
        '<title><![CDATA[عنوان <b>الخبر</b>]]></title><link>https://a.example/1</link><guid isPermaLink="false">id-1</guid>' +
          "<description>never used</description><pubDate>Sun, 19 May 2002 15:21:36 GMT</pubDate>",
      ),
    );
    expect(itemsOf(parseFeed(utf8(feed), "application/rss+xml"))).toEqual([
      {
        guid: "id-1",
        link: "https://a.example/1",
        title: "عنوان <b>الخبر</b>",
        publishedAt: Date.UTC(2002, 4, 19, 15, 21, 36),
      },
    ]);
  });

  it("reads the channel ttl and gives null when it is not a whole number", () => {
    const ttlOf = (value: string) => {
      const result = parseFeed(utf8(rss("", `<ttl>${value}</ttl>`)), undefined);
      if (!result.ok) throw new Error(result.reason);
      return result.feed.ttlMinutes;
    };
    expect([ttlOf("90"), ttlOf("soon"), ttlOf("-5")]).toEqual([90, null, null]);
  });

  it("gives null for an item with no guid, and takes a guid or link in any order", () => {
    const [first] = itemsOf(
      parseFeed(utf8(rss(item("<link>https://a.example/1</link><title>One</title>"))), undefined),
    );
    expect(first).toMatchObject({ guid: null, link: "https://a.example/1", title: "One", publishedAt: null });
  });

  it("reads an Atom entry through a namespace prefix and prefers the alternate link", () => {
    const feed =
      '<?xml version="1.0"?><a:feed xmlns:a="http://www.w3.org/2005/Atom"><a:title>Site</a:title>' +
      '<a:link rel="self" href="https://a.example/feed"/><a:entry><a:id>urn:1</a:id><a:title>One</a:title>' +
      '<a:link rel="enclosure" href="https://a.example/file"/><a:link rel="alternate" href="https://a.example/1"/>' +
      "<a:updated>2003-12-13T18:30:02Z</a:updated></a:entry></a:feed>";
    expect(itemsOf(parseFeed(utf8(feed), "application/atom+xml"))).toEqual([
      {
        guid: "urn:1",
        link: "https://a.example/1",
        title: "One",
        publishedAt: Date.UTC(2003, 11, 13, 18, 30, 2),
      },
    ]);
  });

  it("does not take an Atom link inside an RSS channel for an item link", () => {
    const feed =
      '<?xml version="1.0"?><rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom"><channel>' +
      '<atom:link rel="self" href="https://a.example/feed"/><item><title>One</title><atom:link href="https://x.example/"/></item>' +
      "</channel></rss>";
    expect(itemsOf(parseFeed(utf8(feed), undefined))[0]?.link).toBeNull();
  });
});

describe("parseFeed charsets", () => {
  const LATIN = [
    0x3c, 0x74, 0x69, 0x74, 0x6c, 0x65, 0x3e, 0x63, 0x61, 0x66, 0xe9, 0x3c, 0x2f, 0x74, 0x69, 0x74, 0x6c,
    0x65, 0x3e,
  ];
  const latinFeed = (declaration: string) =>
    new Uint8Array([
      ...utf8(`${declaration}<rss version="2.0"><channel><item>`),
      ...LATIN,
      ...utf8("</item></channel></rss>"),
    ]);
  const CHARSETS: [string, string, string | undefined][] = [
    ["the header's charset", '<?xml version="1.0"?>', "application/rss+xml; charset=ISO-8859-1"],
    ["the declaration when the header has none", '<?xml version="1.0" encoding="windows-1252"?>', "text/xml"],
    [
      "the header over a declaration",
      '<?xml version="1.0" encoding="utf-8"?>',
      'text/xml; charset="iso-8859-1"',
    ],
  ];
  it.each(CHARSETS)("decodes by %s", (_what, declaration, contentType) => {
    expect(itemsOf(parseFeed(latinFeed(declaration), contentType))[0]?.title).toBe("café");
  });

  it("strips a UTF-8 byte order mark", () => {
    const body = new Uint8Array([0xef, 0xbb, 0xbf, ...utf8(rss(item("<title>One</title>")))]);
    expect(itemsOf(parseFeed(body, undefined))[0]?.title).toBe("One");
  });
});

describe("parseFeed refusals", () => {
  const long = (count: number) => "x".repeat(count);
  const deep = (levels: number) =>
    `<?xml version="1.0"?><rss version="2.0"><channel>${"<a>".repeat(levels)}${"</a>".repeat(levels)}</channel></rss>`;
  const REFUSED: [string, string, Uint8Array | string, string | undefined][] = [
    [
      "a DOCTYPE",
      "doctype",
      `<?xml version="1.0"?><!DOCTYPE rss><rss version="2.0"><channel/></rss>`,
      undefined,
    ],
    [
      "an entity declaration",
      "doctype",
      `<?xml version="1.0"?><!DOCTYPE rss [<!ENTITY a "aaaa"><!ENTITY b "&a;&a;&a;">]><rss version="2.0"><channel><item><title>&b;</title></item></channel></rss>`,
      undefined,
    ],
    [
      "an external DTD",
      "doctype",
      `<!DOCTYPE rss SYSTEM "http://x.example/a.dtd"><rss version="2.0"><channel/></rss>`,
      undefined,
    ],
    ["a charset nobody knows", "unsupported_charset", rss(""), "text/xml; charset=x-no-such-charset"],
    ["a page that is not a feed", "not_feed", "<html><body>Hello</body></html>", undefined],
    ["plain text", "bad_xml", "Hello", undefined],
    ["an RSS document with no channel", "not_feed", '<rss version="2.0"></rss>', undefined],
    [
      "an Atom feed in the wrong namespace",
      "not_feed",
      '<feed xmlns="http://example.com/x"><entry/></feed>',
      undefined,
    ],
    ["XML that is not well formed", "bad_xml", rss("<item><title>One</item>"), undefined],
    ["an unclosed document", "bad_xml", '<rss version="2.0"><channel><item>', undefined],
    ["an entity no table knows", "bad_xml", rss(item("<title>&nosuchentity;x</title>")), undefined],
    ["elements nested 33 deep", "too_deep", deep(FEED_PARSE_LIMITS.depth - 1), undefined],
    ["a title of 513 characters", "field_too_long", rss(item(`<title>${long(513)}</title>`)), undefined],
    [
      "a link of 2049 characters",
      "field_too_long",
      rss(item(`<link>https://a.example/${long(2049 - 18)}</link>`)),
      undefined,
    ],
    ["a guid of 2049 characters", "field_too_long", rss(item(`<guid>${long(2049)}</guid>`)), undefined],
    ["bytes over the cap", "too_large", new Uint8Array(FEED_PARSE_LIMITS.bytes + 1), undefined],
  ];
  it.each(REFUSED)("refuses %s", (_what, reason, body, contentType) => {
    const result = parseFeed(typeof body === "string" ? utf8(body) : body, contentType);
    expect(result).toEqual({ ok: false, reason });
  });
});

describe("parseFeed text that looks like a refusal", () => {
  const long = (count: number) => "x".repeat(count);

  it("decodes the named entities of HTML that feeds use without declaring them", () => {
    const feed = rss(item("<title>caf&eacute;&nbsp;&amp;&nbsp;th&eacute;</title>"));
    expect(itemsOf(parseFeed(utf8(feed), undefined))[0]?.title).toBe("café & thé");
  });

  it.each([
    ["a non-breaking space", "a&nbsp;b", "a b"],
    ["a copyright sign", "&copy; 2026", "© 2026"],
  ])("decodes %s from the HTML entity table", (_what, raw, expected) => {
    const feed = rss(item(`<title>${raw}</title>`));
    expect(itemsOf(parseFeed(utf8(feed), undefined))[0]?.title).toBe(expected);
  });

  it("keeps a DOCTYPE written inside CDATA as text", () => {
    const feed = rss(item("<title><![CDATA[<!DOCTYPE x [<!ENTITY a 'b'>]>]]></title>"));
    expect(itemsOf(parseFeed(utf8(feed), undefined))[0]?.title).toBe("<!DOCTYPE x [<!ENTITY a 'b'>]>");
  });

  it("accepts a title of exactly 512 characters, a link and a guid of exactly 2048", () => {
    const feed = rss(
      item(
        `<title>${long(512)}</title><link>https://a.example/${long(2048 - 18)}</link><guid>${long(2048)}</guid>`,
      ),
    );
    expect(itemsOf(parseFeed(utf8(feed), undefined))).toHaveLength(1);
  });
});

describe("parseFeed item cap", () => {
  const numbered = (count: number, dated: boolean) =>
    rss(
      Array.from({ length: count }, (_, at) =>
        item(
          `<title>t${at}</title><guid>g${at}</guid>` +
            (dated ? `<pubDate>${new Date(Date.UTC(2030, 0, 1 + (at % 28))).toUTCString()}</pubDate>` : ""),
        ),
      ).join(""),
    );

  it("keeps the first 200 items in document order when no item has a date", () => {
    const items = itemsOf(parseFeed(utf8(numbered(201, false)), undefined));
    expect(items).toHaveLength(200);
    expect(items[0]?.guid).toBe("g0");
    expect(items.at(-1)?.guid).toBe("g199");
  });

  it("keeps the newest 200 by date, newest first, when items have dates", () => {
    const feed = rss(
      Array.from({ length: 201 }, (_, at) =>
        item(
          `<guid>g${at}</guid><pubDate>${new Date(Date.UTC(2030, 0, 1) + at * 86_400_000).toUTCString()}</pubDate>`,
        ),
      ).join(""),
    );
    const items = itemsOf(parseFeed(utf8(feed), undefined));
    expect(items).toHaveLength(200);
    expect(items[0]?.guid).toBe("g200");
    expect(items.some((one) => one.guid === "g0")).toBe(false);
  });
});
