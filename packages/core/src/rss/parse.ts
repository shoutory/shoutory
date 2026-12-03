import sax, { type Tag } from "sax";
import { readAtomDate, readRfc822Date } from "./dates.js";

export const FEED_PARSE_LIMITS = {
  bytes: 2 * 1024 * 1024,
  items: 200,
  depth: 32,
  title: 512,
  link: 2048,
  guid: 2048,
} as const;

export interface FeedItem {
  readonly guid: string | null;
  readonly link: string | null;
  readonly title: string | null;
  readonly publishedAt: number | null;
}

export interface ParsedFeed {
  readonly ttlMinutes: number | null;
  /** At most 200, newest first when any carries a date, else in document order. */
  readonly items: readonly FeedItem[];
}

export type ParseRefusal =
  | "too_large"
  | "unsupported_charset"
  | "not_feed"
  | "bad_xml"
  | "doctype"
  | "too_deep"
  | "field_too_long";

export type ParseResult =
  | { readonly ok: true; readonly feed: ParsedFeed }
  | { readonly ok: false; readonly reason: ParseRefusal };

class Refused extends Error {
  constructor(readonly reason: ParseRefusal) {
    super(reason);
  }
}

const ATOM = "http://www.w3.org/2005/Atom";

// The header's charset wins over the document's own declaration.
function charsetOf(bytes: Uint8Array, contentType: string | undefined): string {
  const header = /;\s*charset\s*=\s*"?([^";\s]+)/i.exec(contentType ?? "")?.[1];
  if (header !== undefined) return header;
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return "utf-16le";
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return "utf-16be";
  const head = new TextDecoder("latin1").decode(bytes.subarray(0, 256));
  return /^\s*<\?xml[^>]*?\sencoding\s*=\s*["']([A-Za-z0-9._-]+)["']/.exec(head)?.[1] ?? "utf-8";
}

function decode(bytes: Uint8Array, contentType: string | undefined): string {
  let decoder: TextDecoder;
  try {
    decoder = new TextDecoder(charsetOf(bytes, contentType), { fatal: true });
  } catch (error) {
    if (error instanceof RangeError) throw new Refused("unsupported_charset");
    throw error;
  }
  try {
    return decoder.decode(bytes);
  } catch (error) {
    if (error instanceof TypeError) throw new Refused("bad_xml");
    throw error;
  }
}

type Key = "title" | "link" | "guid" | "date" | "updated";
const RSS_FIELDS: Readonly<Record<string, Key>> = {
  title: "title",
  link: "link",
  guid: "guid",
  pubDate: "date",
};
const ATOM_FIELDS: Readonly<Record<string, Key>> = {
  title: "title",
  id: "guid",
  published: "date",
  updated: "updated",
};

type Draft = Record<Key, string | null>;

const tooLong = (text: string | null, max: number) =>
  text !== null && text.length > max && [...text].length > max;

function finish(draft: Draft, atom: boolean): FeedItem {
  if (
    tooLong(draft.title, FEED_PARSE_LIMITS.title) ||
    tooLong(draft.link, FEED_PARSE_LIMITS.link) ||
    tooLong(draft.guid, FEED_PARSE_LIMITS.guid)
  )
    throw new Refused("field_too_long");
  const dateText = draft.date ?? draft.updated;
  const read = atom ? readAtomDate : readRfc822Date;
  return {
    guid: draft.guid,
    link: draft.link,
    title: draft.title,
    publishedAt: dateText === null ? null : read(dateText),
  };
}

// Dated items come newest first, undated ones after them in document order; with no date anywhere the document's own
// order stands, which is newest first in nearly every feed.
function newest(items: FeedItem[]): FeedItem[] {
  if (!items.some((one) => one.publishedAt !== null)) return items.slice(0, FEED_PARSE_LIMITS.items);
  const at = (one: FeedItem) => one.publishedAt ?? Number.NEGATIVE_INFINITY;
  return items
    .map((one, order) => ({ one, order }))
    .sort((a, b) => (at(a.one) === at(b.one) ? a.order - b.order : at(b.one) > at(a.one) ? 1 : -1))
    .slice(0, FEED_PARSE_LIMITS.items)
    .map(({ one }) => one);
}

interface Read {
  ttl: number | null;
  items: FeedItem[];
}

// Reads the tokenizer's events in one pass. Only the direct children of an item are taken, and a prefix is matched by
// namespace, so an Atom link inside an RSS item is not the item's link.
class FeedReader {
  private atom = false;
  private sawChannel = false;
  private readonly path: { local: string; uri: string }[] = [];
  private item: Draft | null = null;
  private alternate: string | null = null;
  private field: { key: Key | "ttl"; depth: number } | null = null;
  private text = "";
  private ttl: number | null = null;
  private readonly items: FeedItem[] = [];

  private get itemDepth() {
    return this.atom ? 2 : 3;
  }

  private get uri() {
    return this.atom ? ATOM : "";
  }

  open(tag: Tag): void {
    this.path.push({ local: tag.local, uri: tag.uri });
    if (this.path.length > FEED_PARSE_LIMITS.depth) throw new Refused("too_deep");
    if (this.path.length === 1) {
      this.openRoot(tag);
      return;
    }
    if (this.path.length === 2 && !this.atom && tag.uri === "" && tag.local === "channel")
      this.sawChannel = true;
    if (this.path.length === this.itemDepth) this.openItem(tag);
    else if (this.path.length === this.itemDepth + 1 && tag.uri === this.uri) this.openField(tag);
  }

  write(part: string): void {
    if (this.field !== null) this.text += part;
  }

  close(): void {
    const depth = this.path.length;
    if (this.field !== null && this.field.depth === depth) this.endField(this.field.key);
    else if (this.item !== null && depth === this.itemDepth) this.endItem(this.item);
    this.path.pop();
  }

  result(): Read {
    if (this.path.length !== 0) throw new Refused("bad_xml");
    if (!this.atom && !this.sawChannel) throw new Refused("not_feed");
    return { ttl: this.ttl, items: this.items };
  }

  private openRoot(tag: Tag): void {
    this.atom = tag.uri === ATOM && tag.local === "feed";
    if (!this.atom && !(tag.uri === "" && tag.local === "rss")) throw new Refused("not_feed");
  }

  private openItem(tag: Tag): void {
    const named = tag.uri === this.uri && tag.local === (this.atom ? "entry" : "item");
    const inChannel = this.atom || this.path[1]?.local === "channel";
    if (!inChannel) return;
    if (named) {
      this.item = { title: null, link: null, guid: null, date: null, updated: null };
      this.alternate = null;
    } else if (!this.atom && tag.uri === "" && tag.local === "ttl") this.startField("ttl");
  }

  private openField(tag: Tag): void {
    if (this.item === null) return;
    if (this.atom && tag.local === "link") {
      this.takeAlternate(tag);
      return;
    }
    const key = (this.atom ? ATOM_FIELDS : RSS_FIELDS)[tag.local];
    if (key !== undefined) this.startField(key);
  }

  private takeAlternate(tag: Tag): void {
    const href = tag.attributes.href?.value.trim();
    const rel = tag.attributes.rel?.value ?? "alternate";
    if (rel === "alternate" && href && this.alternate === null) this.alternate = href;
  }

  private startField(key: Key | "ttl"): void {
    this.field = { key, depth: this.path.length };
    this.text = "";
  }

  private endField(key: Key | "ttl"): void {
    const value = this.text.trim();
    if (key === "ttl") this.ttl = /^\d{1,6}$/.test(value) ? Number(value) : null;
    else if (this.item !== null && value !== "") this.item[key] = value;
    this.field = null;
  }

  private endItem(item: Draft): void {
    if (this.atom) item.link = this.alternate;
    this.items.push(finish(item, this.atom));
    this.item = null;
  }
}

// The tokenizer knows the named entities of HTML, which feeds use without declaring them (sax uses its HTML entity table
// unless strictEntities is set, see lib/sax.js in https://github.com/isaacs/sax-js), and fetches nothing. Any DOCTYPE
// token ends the read, so an entity a document defines is never expanded.
function tokenize(text: string): Read {
  const parser = sax.parser(true, { xmlns: true });
  const reader = new FeedReader();
  parser.onopentag = (tag) => reader.open(tag);
  parser.ontext = (part) => reader.write(part);
  parser.oncdata = (part) => reader.write(part);
  parser.onclosetag = () => reader.close();
  parser.ondoctype = () => {
    throw new Refused("doctype");
  };
  parser.onerror = () => {
    throw new Refused("bad_xml");
  };
  parser.write(text).close();
  return reader.result();
}

export function parseFeed(bytes: Uint8Array, contentType: string | undefined): ParseResult {
  try {
    if (bytes.length > FEED_PARSE_LIMITS.bytes) throw new Refused("too_large");
    const read = tokenize(decode(bytes, contentType));
    return { ok: true, feed: { ttlMinutes: read.ttl, items: newest(read.items) } };
  } catch (error) {
    if (error instanceof Refused) return { ok: false, reason: error.reason };
    throw error;
  }
}
