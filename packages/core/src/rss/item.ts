import { createHash } from "node:crypto";
import { applyDefaults, type TextDefaults } from "../content/defaults.js";
import type { Draft, Variant } from "../content/document.js";
import { buildSnapshot, type Snapshot, snapshotHash } from "../content/snapshot.js";

export interface KeyFields {
  readonly guid: string | null;
  readonly link: string | null;
  readonly title: string | null;
  readonly publishedAt: number | null;
}

const digest = (kind: string, value: string) =>
  createHash("sha256").update(`${kind}\n${value}`, "utf8").digest();

/**
 * The key of an item in its feed: the guid, else the link, else the title with its date. An item with neither a link
 * nor a title has nothing to post and gets none. The kind goes into the hash, so a guid and a link of the same text are
 * two keys.
 */
export function itemKey(item: KeyFields): Buffer | null {
  const title = item.title?.trim() ?? "";
  if (title === "" && item.link === null) return null;
  if (item.guid !== null) return digest("guid", item.guid);
  if (item.link !== null) return digest("link", item.link);
  return digest("title", `${title}\n${item.publishedAt ?? ""}`);
}

const TRACKING = /^(utm_.*|fbclid|gclid|dclid|msclkid|yclid|igshid|mc_cid|mc_eid|_hsenc|_hsmi|ref_src)$/i;

const MAX_LINK = 2048;

/**
 * The link without what only tells a site where the reader came from, or null when it is not a web link, holds a control
 * character, or is longer than the database keeps once it is normal: such a link counts as no link.
 */
export function normalizeLink(link: string): string | null {
  if (/\p{Cc}/u.test(link) || !URL.canParse(link)) return null;
  const url = new URL(link);
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  url.hash = "";
  url.username = "";
  url.password = "";
  for (const name of [...url.searchParams.keys()]) if (TRACKING.test(name)) url.searchParams.delete(name);
  return url.href.length > MAX_LINK ? null : url.href;
}

// Whitespace of any kind becomes one space and the other control characters go, so a title is one clean line that the
// database's text type accepts.
const CONTROLS = /\p{Cc}/gu;

export function cleanTitle(raw: string): string | null {
  const cleaned = raw.toWellFormed().replace(/\s+/gu, " ").replace(CONTROLS, "").trim();
  return cleaned === "" ? null : cleaned;
}

export interface ChannelRef {
  readonly id: string;
  readonly manifestDigest: string;
  /** What this channel adds to the item's text, when the feed asks for it. */
  readonly defaults?: TextDefaults;
}

export interface ItemSnapshot {
  readonly snapshot: Snapshot;
  readonly hash: Buffer;
}

const textOf = (item: { title: string | null; link: string | null }) =>
  [item.title, item.link].filter((part) => part !== null).join("\n");

/** One plain text variant per channel; the title and the link are bounded before they reach this. */
export function snapshotOfItem(
  item: { title: string | null; link: string | null },
  channels: readonly ChannelRef[],
): ItemSnapshot {
  const text = textOf(item);
  const variants: Variant[] = channels.map((channel) => ({
    channel_id: channel.id,
    locale: null,
    post_type: "text",
    text: applyDefaults(text, channel.defaults ?? {}),
    parts: [],
    settings: {},
    media: [],
  }));
  const draft: Draft = { variants };
  const built = buildSnapshot(draft, {
    variants: channels.map((channel) => ({ channel_id: channel.id, locale: null, settings: {} })),
    media: {},
    manifestDigest: Object.fromEntries(channels.map((channel) => [channel.id, channel.manifestDigest])),
  });
  if (!built.ok) throw new Error("a feed item's snapshot is bounded and cannot be too large");
  return { snapshot: built.snapshot, hash: snapshotHash(built.snapshot) };
}
