import { isImageType, isVideoType, MAX_UPLOAD_BYTES } from "@shoutory/core/media";
import type { EgressRequest, EgressResponse } from "@shoutory/provider-sdk/egress";
import { EgressError } from "@shoutory/provider-sdk/egress/errors";
import { fileTypeFromBuffer } from "file-type";
import { Refusal } from "../errors/refusal.js";
import type { Logger } from "../logging/logger.js";
import { isHeic } from "./shared.js";

export type ImportFetch = (request: EgressRequest) => Promise<EgressResponse>;

/** The whole fetch, body included: a 64 MiB file cannot be moved by the default 15 s on a slow link. */
const IMPORT_TIMEOUT_MS = 60_000;
// `fileTypeFromBuffer` needs no more than this to name any type it knows.
const SAMPLE_BYTES = 4100;

type Reason = "address_not_allowed" | "too_large" | "unsupported_type" | "heic_unsupported" | "fetch_failed";
const refused = (reason: Reason) =>
  new Refusal("unprocessable_content", `import refused: ${reason}`, { details: { reason } });

/** One fixed reason for each egress failure, so the answer is no port scanner and never names the class, host or URL. */
export function reasonOf(error: EgressError): Reason {
  switch (error.class) {
    case "invalid_url":
    case "blocked_url":
    case "blocked_address":
    case "host_not_allowed":
    case "too_many_redirects":
    case "redirect_refused":
      return "address_not_allowed";
    case "size_exceeded":
      return "too_large";
    default:
      return "fetch_failed";
  }
}

/**
 * The bytes of the URL. The request's own signal goes with the time limit, so a client that disconnects ends the fetch
 * (and the slot is handed back) instead of keeping both for the rest of the minute.
 */
export async function download(
  getFile: ImportFetch,
  url: string,
  logger: Logger | undefined,
  signal: AbortSignal,
): Promise<Uint8Array> {
  let response: EgressResponse;
  try {
    response = await getFile({
      url,
      headers: { "accept-encoding": "identity", accept: "image/*,video/*" },
      timeoutMs: IMPORT_TIMEOUT_MS,
      maxBytes: MAX_UPLOAD_BYTES,
      signal,
    });
  } catch (error) {
    if (!(error instanceof EgressError)) throw error;
    logger?.warn({ class: error.class }, "an import was refused");
    throw refused(reasonOf(error));
  }
  if (response.status !== 200) throw refused("fetch_failed");
  const encoding = response.headers["content-encoding"];
  if (encoding !== undefined && String(encoding).trim().toLowerCase() !== "identity")
    throw refused("unsupported_type");
  return response.body;
}

export async function typeOf(bytes: Uint8Array): Promise<string> {
  const found = await fileTypeFromBuffer(bytes.subarray(0, SAMPLE_BYTES));
  if (found && isHeic(found.mime, "")) throw refused("heic_unsupported");
  if (!found || !(isImageType(found.mime) || isVideoType(found.mime))) throw refused("unsupported_type");
  return found.mime;
}

export const streamOf = (bytes: Uint8Array) =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
