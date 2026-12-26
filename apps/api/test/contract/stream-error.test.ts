import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import { describe, expect, it } from "vitest";

// What the person receives when an answer cannot be sent at all: only a real server shows it. Touching `body` makes the
// server take the way it takes for any response it cannot send from what it kept at construction.
const failing = () =>
  new ReadableStream({ start: (stream) => stream.error(new Error("open /data/media/private: EACCES")) });

const CASES: [string, () => Response][] = [
  [
    "its body fails before the first byte",
    () => {
      const answer = new Response(failing());
      expect(answer.body).not.toBeNull();
      return answer;
    },
  ],
  [
    "its body is already held by a reader",
    () => {
      const answer = new Response("text");
      answer.body?.getReader();
      return answer;
    },
  ],
];

describe("a response that cannot be sent", () => {
  it.each(CASES)("answers 500 without the error text when %s", async (_title, respond) => {
    const port = Promise.withResolvers<number>();
    const server = serve({ fetch: respond, hostname: "127.0.0.1", port: 0 }, (address: AddressInfo) =>
      port.resolve(address.port),
    );
    try {
      const answer = await fetch(`http://127.0.0.1:${await port.promise}/`);
      expect([answer.status, await answer.text()]).toEqual([500, "Internal Server Error"]);
    } finally {
      server.close();
    }
  });
});
