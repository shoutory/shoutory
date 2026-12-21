import type { StorageDriver } from "@shoutory/core/storage";
import { fileTypeFromBuffer } from "file-type";

// `fileTypeFromBuffer` needs no more than this to name any type it knows.
export const SAMPLE_BYTES = 4100;

/** The type of a file from its first bytes, never from what the sender claimed; undefined when no known type matches. */
export async function sniffedType(sample: Uint8Array): Promise<string | undefined> {
  return (await fileTypeFromBuffer(sample))?.mime;
}

export async function sniffStored(storage: StorageDriver, key: string): Promise<string | undefined> {
  const sample = await storage.get(key, { start: 0, end: SAMPLE_BYTES - 1 });
  if (sample === null) throw new Error("the original of an uploaded asset is missing");
  return sniffedType(new Uint8Array(await new Response(sample).arrayBuffer()));
}
