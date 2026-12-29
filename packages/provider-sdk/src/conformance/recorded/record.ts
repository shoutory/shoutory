import { liveExchange } from "./live.js";
import { loadRecordedAnswers, type RecordingOrigin } from "./loader.js";
import type { PlaceholderMap } from "./placeholders.js";
import { type RecordedExchange, scrubExchange } from "./scrubber.js";

function parsed(text: string | undefined): unknown {
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

function redacted(exchange: RecordedExchange, map: PlaceholderMap): RecordedExchange {
  const { request, response } = scrubExchange(exchange);
  const headers = (all: Readonly<Record<string, string>>) =>
    Object.fromEntries(Object.entries(all).map(([name, value]) => [name, map.redact(value)]));
  return {
    request: {
      method: request.method,
      url: map.redact(request.url),
      headers: headers(request.headers),
      ...(request.body === undefined ? {} : { body: map.redact(request.body) }),
    },
    response: {
      status: response.status,
      headers: headers(response.headers),
      ...(response.body === undefined ? {} : { body: map.redact(response.body) }),
    },
  };
}

// Every identifier of every answer is mapped before any exchange is cleaned, so an identifier seen late
// is also removed from the exchanges before it. The text is checked once more before it is returned.
export function recordingText(
  origin: RecordingOrigin,
  exchanges: readonly RecordedExchange[],
  map: PlaceholderMap,
  scenarios?: readonly string[],
): string {
  for (const { request, response } of exchanges) {
    map.learn(parsed(request.body));
    map.learn(parsed(response.body));
  }
  // A real account's answers keep only what the live rule names; a simulator's hold our own words.
  const clean = (one: RecordedExchange) =>
    origin === "live" ? liveExchange(scrubExchange(one), { sweep: map.sweep }) : redacted(one, map);
  const recording = {
    origin,
    ...(scenarios === undefined ? {} : { scenarios }),
    exchanges: exchanges.map(clean),
  };
  const text = JSON.stringify(recording, null, 2);
  map.refuseIfHolding(text);
  // The loader applies the live rule once more; a text it would refuse is never handed out to be written.
  if (origin === "live") loadRecordedAnswers(text);
  return text;
}
