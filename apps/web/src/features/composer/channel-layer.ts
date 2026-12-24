import type { TextDefaults } from "@shoutory/core/content/defaults";
import { resolveVariables, unresolvedVariables } from "@shoutory/core/content/variables";
import { ApiError, requestPages } from "../../http/client";
import type { Channel } from "../channels/channel-facts";
import { snippetList, valuesOf } from "./helpers/helpers-data";

/** What a channel adds to the shared text, or nothing for a channel with no default. */
export type LayerOf = (channelId: string) => TextDefaults | undefined;

export const NO_LAYER: LayerOf = () => undefined;

export function layersOf(channels: readonly Channel[]): LayerOf {
  const layers = new Map(
    channels.flatMap((channel) => {
      const { default_signature: signature, default_utm: utm } = channel;
      return signature === null && utm === null ? [] : [[channel.id, { signature, utm }] as const];
    }),
  );
  return (channelId) => layers.get(channelId);
}

async function variableValues(workspaceBase: string) {
  try {
    return valuesOf(await requestPages(snippetList, `${workspaceBase}/snippets?limit=100`));
  } catch (error) {
    // Without the values a signature keeps its tokens and the checks name them.
    if (error instanceof ApiError) return {};
    throw error;
  }
}

/**
 * The channels with the variables of their signatures written in: a scheduled draft holds the values, so the layer must
 * too, or it would not be found under the saved text.
 */
export async function withSignatureValues(channels: Channel[], workspaceBase: string): Promise<Channel[]> {
  const needed = channels.some((one) => unresolvedVariables(one.default_signature ?? "").length > 0);
  if (!needed) return channels;
  const values = await variableValues(workspaceBase);
  return channels.map((one) =>
    one.default_signature === null
      ? one
      : { ...one, default_signature: resolveVariables(one.default_signature, values) },
  );
}
