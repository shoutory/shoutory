import type { Fixture } from "../integration/auth/harness.js";

// A client of the live-update stream: it reads the body in the background and keeps every byte, so a test can wait for
// a frame, for a quiet period or for the stream to end.
export interface Frame {
  readonly event: string | undefined;
  readonly data: string | undefined;
  readonly id: string | undefined;
  readonly retry: string | undefined;
  readonly comment: string | undefined;
}

export interface Stream {
  readonly status: number;
  readonly headers: Headers;
  /** Everything received so far. */
  text(): string;
  frames(): Frame[];
  /** Resolves true when a frame matching the test has arrived, false after `ms`. */
  waitFor(test: (frame: Frame) => boolean, ms: number): Promise<boolean>;
  /** Resolves true when the server has ended the stream, false after `ms`. */
  ended(ms: number): Promise<boolean>;
  close(): void;
}

const lineOf = (lines: string[], name: string): string | undefined =>
  lines
    .find((line) => line.startsWith(`${name}:`))
    ?.slice(name.length + 1)
    .trimStart();

export function parseFrames(text: string): Frame[] {
  return text
    .split("\n\n")
    .filter((block) => block.trim() !== "")
    .map((block) => {
      const lines = block.split("\n");
      return {
        event: lineOf(lines, "event"),
        data: lineOf(lines, "data"),
        id: lineOf(lines, "id"),
        retry: lineOf(lines, "retry"),
        comment: lines.find((line) => line.startsWith(":")),
      };
    });
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function openStream(
  fx: Fixture,
  path: string,
  headers: Record<string, string> = {},
): Promise<Stream> {
  const controller = new AbortController();
  const answer = await fx.request(path, { headers, signal: controller.signal });
  let received = "";
  let over = false;
  const reader = answer.body?.getReader();
  const decoder = new TextDecoder();
  const pump = (async () => {
    try {
      while (reader) {
        const next = await reader.read();
        if (next.done) break;
        received += decoder.decode(next.value, { stream: true });
      }
    } catch {
      // An aborted read ends the stream for the test, which is what close() asks for.
    } finally {
      over = true;
    }
  })();
  if (!reader) over = true;
  return {
    status: answer.status,
    headers: answer.headers,
    text: () => received,
    frames: () => parseFrames(received),
    async waitFor(test, ms) {
      const deadline = Date.now() + ms;
      while (Date.now() < deadline) {
        if (parseFrames(received).some(test)) return true;
        await sleep(20);
      }
      return parseFrames(received).some(test);
    },
    async ended(ms) {
      return Promise.race([pump.then(() => true), sleep(ms).then(() => over)]);
    },
    // Cancelling the body is what a browser that goes away does; it reaches the server as an abort of the stream.
    close: () => {
      controller.abort();
      void reader?.cancel().catch(() => undefined);
    },
  };
}
