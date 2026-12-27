import { claimedType, MAX_UPLOAD_BYTES } from "@shoutory/core/media";
import { z } from "zod";
import { request } from "../../../http/client";

export const linkSchema = z.object({
  state: z.enum(["ready", "used", "expired"]),
  file_name: z.string(),
  content_type: z.string().nullable(),
  size_bytes: z.number().nullable(),
  expires_at: z.string(),
});
export type UploadLink = z.infer<typeof linkSchema>;

export const readLink = (token: string) =>
  request(linkSchema, "/api/me/upload-link", { method: "POST", body: { token } });

// A large file on a slow link takes far longer than any other call.
const SEND_LIMIT_MS = 10 * 60_000;

export const sendFile = (token: string, file: File) =>
  request(z.object({ id: z.string() }), `/api/v1/uploads/${encodeURIComponent(token)}`, {
    method: "PUT",
    body: file,
    timeoutMs: SEND_LIMIT_MS,
  });

/**
 * What would make the server refuse this file. It is checked here because a refused send spends the link. A browser
 * that cannot name the type leaves the answer to the server.
 */
export function refusedHere(link: UploadLink, file: File): "too_large" | "wrong_type" | "other_size" | null {
  if (file.size > Math.min(link.size_bytes ?? MAX_UPLOAD_BYTES, MAX_UPLOAD_BYTES)) return "too_large";
  if (file.type !== "" && link.content_type !== null)
    if (claimedType(file.type) !== claimedType(link.content_type)) return "wrong_type";
  return link.size_bytes !== null && file.size !== link.size_bytes ? "other_size" : null;
}
