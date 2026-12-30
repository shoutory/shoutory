import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { liveExchange } from "./live.js";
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
  // A file with none would compare equal to anything that made none.
  exchanges: z.array(exchangeSchema).min(1).max(MAX_ENTRIES),
  // The steps a run was limited to; absent for a full run.
  scenarios: z.array(z.string().max(64)).min(1).max(MAX_ENTRIES).optional(),
});

export type RecordingOrigin = z.infer<typeof recordingSchema>["origin"];
export interface Recording {
  readonly origin: RecordingOrigin;
  readonly exchanges: readonly RecordedExchange[];
  readonly scenarios?: readonly string[] | undefined;
}

// What the live script keeps between its two phases: ids under names, and the exchanges so far.
const savedRunSchema = z.object({
  ids: z.array(z.tuple([z.string(), z.string()])),
  exchanges: z.array(exchangeSchema),
});

export const isSavedRun = (value: unknown): boolean => savedRunSchema.safeParse(value).success;

// The message quotes no key: a key can name an account.
const refuseKey = (): never => {
  throw new Error("a live recording holds a key that is not a field name");
};

// A file the scrubber would still change is a raw capture and is refused; the message names the exchange, never its content.
export function loadRecordedAnswers(text: string): Recording {
  if (Buffer.byteLength(text) > MAX_FILE_BYTES) throw new Error("recorded answers file is too large");
  const recording = recordingSchema.parse(JSON.parse(text));
  const raw = recording.exchanges.findIndex(
    (exchange) => !isDeepStrictEqual(scrubExchange(exchange), exchange),
  );
  if (raw >= 0) throw new Error(`recorded exchange ${raw} still holds a secret: scrub the capture first`);
  if (recording.origin !== "live") return recording;
  const open = recording.exchanges.findIndex(
    (exchange) => !isDeepStrictEqual(liveExchange(exchange, { unfit: refuseKey }), exchange),
  );
  if (open >= 0)
    throw new Error(`recorded exchange ${open} holds what a live recording may not: record it again`);
  return recording;
}
