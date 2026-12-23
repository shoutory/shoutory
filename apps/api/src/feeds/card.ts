import { isImageType } from "@shoutory/core/media";
import type { EgressRequest, EgressResponse } from "@shoutory/provider-sdk/egress";
import { EgressError } from "@shoutory/provider-sdk/egress/errors";
import { sniffedType } from "../storage/sniff.js";

// What a linked page says of itself, read for a link card. The address is the member's, so it is reached only through
// the egress client under the operator policy, and a page that cannot be read gives no card, whatever the reason.

export interface LinkCard {
  /** The address as the person typed it. */
  readonly uri: string;
  /** The page's own words, shown as plain text only; so is the description. */
  readonly title: string;
  readonly description: string;
  readonly image?: { readonly bytes: Uint8Array; readonly mime: string };
}

export type CardEgress = (request: EgressRequest) => Promise<EgressResponse>;

const PAGE_BYTES = 1024 * 1024;
const IMAGE_BYTES = 10 * PAGE_BYTES;
/** The page and its image together. */
const TIMEOUT_MS = 10_000;
const TITLE_CHARS = 300;
const DESCRIPTION_CHARS = 1000;
const URL_CHARS = 2000;

// Sticky patterns whose parts cannot match the same characters, so a tag is read in one pass whatever it holds.
const NAME = /[a-z][^\s/>]*/iy;
const ATTRIBUTE = /[\s/]*([^\s/>=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/y;
const RAW_TEXT: Readonly<Record<string, RegExp>> = {
  title: /<\/title/gi,
  script: /<\/script/gi,
  style: /<\/style/gi,
};

const matchAt = (pattern: RegExp, text: string, from: number) => {
  pattern.lastIndex = from;
  return pattern.exec(text);
};

function attributesOf(html: string, from: number) {
  const attributes = new Map<string, string>();
  let end = from;
  for (let found = matchAt(ATTRIBUTE, html, end); found; found = matchAt(ATTRIBUTE, html, end)) {
    const [whole, name = "", double, single, bare] = found;
    attributes.set(name.toLowerCase(), double ?? single ?? bare ?? "");
    end += whole.length;
  }
  return { attributes, end };
}

interface Tag {
  readonly name: string;
  readonly attributes: ReadonlyMap<string, string>;
  /** What a title, script or style holds. */
  readonly text: string;
}

// The tag whose name starts at `from`, and where to read on. A tag cut off by the end of the page is read as it is.
function tagAt(html: string, from: number, name: string) {
  const { attributes, end } = attributesOf(html, from + name.length);
  const closed = html.indexOf(">", end);
  const start = closed < 0 ? html.length : closed + 1;
  const raw = RAW_TEXT[name];
  const next = raw === undefined ? start : (matchAt(raw, html, start)?.index ?? html.length);
  return { tag: { name, attributes, text: html.slice(start, next) }, next };
}

// The opening tags up to the body, past comments and the text of scripts and styles.
function* headTags(html: string): Generator<Tag> {
  for (let from = html.indexOf("<"); from >= 0; ) {
    let next = from + 1;
    if (html.startsWith("<!--", from)) {
      const end = html.indexOf("-->", from + 4);
      next = end < 0 ? html.length : end;
    } else {
      const name = matchAt(NAME, html, next)?.[0].toLowerCase();
      if (name === "body") return;
      if (name !== undefined) {
        const found = tagAt(html, next, name);
        yield found.tag;
        next = found.next;
      }
    }
    from = html.indexOf("<", next);
  }
}

const NAMED: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

function decoded(text: string): string {
  return text.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,4});/gi, (whole, entity: string) => {
    if (!entity.startsWith("#")) return NAMED[entity.toLowerCase()] ?? whole;
    const hex = entity[1]?.toLowerCase() === "x";
    const code = Number.parseInt(entity.slice(hex ? 2 : 1), hex ? 16 : 10);
    return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
}

// The raw text is cut first, so a huge value is never decoded whole; a character may take several as an entity.
function plain(raw: string, chars: number): string {
  // An entity or the cut can leave half a character, which the database refuses.
  const text = decoded(raw.slice(0, chars * 10))
    .toWellFormed()
    .replace(/[\s\p{Cc}]+/gu, " ")
    .trim();
  return Array.from(text).slice(0, chars).join("");
}

function wordsOf(html: string) {
  const metas = new Map<string, string>();
  let title: string | undefined;
  for (const tag of headTags(html)) {
    if (tag.name === "title") title ??= tag.text;
    const key = (tag.attributes.get("property") ?? tag.attributes.get("name"))?.toLowerCase();
    const content = tag.attributes.get("content");
    if (tag.name === "meta" && key && content && !metas.has(key)) metas.set(key, content);
  }
  return {
    title: plain(metas.get("og:title") ?? title ?? "", TITLE_CHARS),
    description: plain(metas.get("og:description") ?? metas.get("description") ?? "", DESCRIPTION_CHARS),
    image: decoded((metas.get("og:image") ?? "").slice(0, URL_CHARS)).trim(),
  };
}

const headerOf = (reply: EgressResponse, name: string) => String(reply.headers[name] ?? "").toLowerCase();

// Nothing but a plain 200 is used: a reply encoded although none was asked for is dropped.
async function get(egress: CardEgress, request: EgressRequest): Promise<EgressResponse | undefined> {
  let reply: EgressResponse;
  try {
    reply = await egress({
      ...request,
      headers: { ...request.headers, "accept-encoding": "identity" },
      timeoutMs: TIMEOUT_MS,
    });
  } catch (error) {
    if (!(error instanceof EgressError)) throw error;
    return undefined;
  }
  const encoding = headerOf(reply, "content-encoding").trim();
  return reply.status === 200 && (encoding === "" || encoding === "identity") ? reply : undefined;
}

function textOf(reply: EgressResponse): string {
  const charset = /charset=["']?([\w-]+)/.exec(headerOf(reply, "content-type"))?.[1];
  try {
    return new TextDecoder(charset ?? "utf-8").decode(reply.body);
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return new TextDecoder().decode(reply.body);
  }
}

async function imageOf(egress: CardEgress, url: string, signal: AbortSignal) {
  const reply = await get(egress, { url, signal, maxBytes: IMAGE_BYTES, headers: { accept: "image/*" } });
  if (reply === undefined) return undefined;
  const mime = await sniffedType(reply.body);
  return mime !== undefined && isImageType(mime) ? { bytes: reply.body, mime } : undefined;
}

/** The card of a page, or `null` when the page gives none. An image that cannot be had costs only the image. */
export async function readLinkCard(uri: string, egress: CardEgress): Promise<LinkCard | null> {
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  // The tags stand in the head, so a longer page is cut rather than refused.
  const page = await get(egress, {
    url: uri,
    signal,
    maxBytes: PAGE_BYTES,
    cutAtMax: true,
    headers: { accept: "text/html" },
  });
  if (page === undefined || !headerOf(page, "content-type").startsWith("text/html")) return null;
  const { title, description, image } = wordsOf(textOf(page));
  if (title === "") return null;
  const found =
    image !== "" && URL.canParse(image, page.url)
      ? await imageOf(egress, new URL(image, page.url).href, signal)
      : undefined;
  return { uri, title, description, ...(found === undefined ? {} : { image: found }) };
}
