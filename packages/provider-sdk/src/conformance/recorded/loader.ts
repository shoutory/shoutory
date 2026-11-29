import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { type RecordedExchange, scrubExchange } from "./scrubber.js";

const MAX_FILE_BYTES = 5_242_880;
const MAX_ENTRIES = 500;
const MAX_BODY_CHARS = 1_048_576;
const MAX_HEADERS = 100;

const headers = z
  .record(z.string().max(256), z.string().max(8192))
  .refine((all) => Object.keys(all).length <= MAX_HEADERS);
const body = z.string().max(MAX_BODY_CHARS).optional();

const exchangeSchema: z.ZodType<RecordedExchange> = z.strictObject({
  request: z.strictObject({
    method: z.string().max(16),
    url: z.string().max(8192),
    headers,
    body,
  }),
  response: z.strictObject({ status: z.number().int().min(100).max(599), headers, body }),
});

// `live` answers came from a real service; `simulator` answers came from our own, and never count as live.
const recordingSchema = z.strictObject({
  origin: z.enum(["live", "simulator"]),
  exchanges: z.array(exchangeSchema).max(MAX_ENTRIES),
});

export type RecordingOrigin = z.infer<typeof recordingSchema>["origin"];
export interface Recording {
  readonly origin: RecordingOrigin;
  readonly exchanges: readonly RecordedExchange[];
}

// A file the scrubber would still change is a raw capture and is refused; the message names the exchange, never its content.
export function loadRecordedAnswers(text: string): Recording {
  if (Buffer.byteLength(text) > MAX_FILE_BYTES) throw new Error("recorded answers file is too large");
  const recording = recordingSchema.parse(JSON.parse(text));
  const raw = recording.exchanges.findIndex(
    (exchange) => !isDeepStrictEqual(scrubExchange(exchange), exchange),
  );
  if (raw >= 0) throw new Error(`recorded exchange ${raw} still holds a secret: scrub the capture first`);
  return recording;
}
