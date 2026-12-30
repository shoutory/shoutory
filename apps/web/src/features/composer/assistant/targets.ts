import { applyDefaults, type TextDefaults } from "@shoutory/core/content/defaults";
import { countText } from "@shoutory/core/counting";
import {
  countersOf,
  type Doc,
  mediaOf,
  overBy,
  type Provider,
  type VariantDoc,
  variantKey,
} from "../composer-data";
import type { Channels } from "../variant-editor";
import { type Box, takers } from "./boxes";

// How a text stands against the channels that take it.

export interface Target {
  channelId: string;
  name: string;
  provider: Provider;
  sent: { captioned?: boolean; settings: Readonly<Record<string, unknown>> };
  /** What the channel lays under a text of the shared box before it sends it. */
  layer: TextDefaults | undefined;
}

function targets(doc: Doc, variants: readonly VariantDoc[], kind: Box["kind"], channels: Channels): Target[] {
  return variants.flatMap((variant) => {
    const provider = channels.providerOf(variant.channelId);
    if (!provider) return [];
    const sent = {
      ...(kind === "part" ? {} : { captioned: mediaOf(doc, variant).length > 0 }),
      settings: variant.settings,
    };
    const layer = kind === "base" ? variant.layer : undefined;
    return [
      { channelId: variant.channelId, name: channels.nameOf(variant.channelId), provider, sent, layer },
    ];
  });
}

export const targetsOf = (doc: Doc, box: Box, channels: Channels): Target[] =>
  targets(doc, takers(doc, box), box.kind, channels);

/** The channel of a fitted post: the variants it was asked for that are still there. */
export const targetsAt = (doc: Doc, keys: readonly string[], channels: Channels): Target[] =>
  targets(
    doc,
    doc.variants.filter((one) => keys.includes(variantKey(one))),
    "base",
    channels,
  );

/** A text of the box as this channel would be sent it. */
export const asSent = (target: Target, text: string): string =>
  target.layer ? applyDefaults(text, target.layer) : text;

/** The channels a post can be fitted to, those that state a length, one for each, in the post's order. */
export function fittable(targets: readonly Target[]): Target[] {
  const held = targets.filter((one) => one.provider.limits.text_length !== undefined);
  return [...new Map(held.map((one) => [one.channelId, one])).values()];
}

export const overOn = (target: Target, text: string, shown: (text: string) => string): number =>
  overBy(countersOf(target.provider, shown(asSent(target, text)), target.sent));

export const statesLength = ({ provider: { limits } }: Target): boolean =>
  limits.text_length !== undefined || limits.text_bytes !== undefined;

/**
 * The length the assistant is asked to shorten to, worked out as the server does: the characters of this text's own
 * kind that fit the strictest channel, since a network that counts bytes holds fewer of them than its number says.
 */
export function strictest(targets: readonly Target[], text: string) {
  const characters = Math.max(1, countText({ unit: "graphemes" }, text));
  const rooms = targets.flatMap(({ provider, name }) => {
    const { text_length: length, text_bytes: bytes } = provider.limits;
    const room = (used: number, limit: number) => Math.floor(limit / Math.max(1, used / characters));
    return [
      ...(length === undefined ? [] : [{ name, count: room(countText(provider.counting, text), length) }]),
      ...(bytes === undefined ? [] : [{ name, count: room(countText({ unit: "bytes" }, text), bytes) }]),
    ];
  });
  return rooms.toSorted((a, b) => a.count - b.count)[0];
}
