import { once } from "node:events";
import { connect, type Socket } from "node:net";
import { Worker } from "node:worker_threads";
import { describe, expect, it } from "vitest";
import { closeEgress, egressFetch } from "./client.js";
import { createOperatorPolicy } from "./policy.js";

// A server on a thread of its own with room for one waiting connection. Told to hold, its thread stops for a while, so
// the room fills. Linux then drops a new connect's first packet and answers the one sent again a second later: a slow
// connect. Other systems answer at once, where the row below shows only that the request goes through.
const SERVER = `
const { parentPort, workerData } = require("node:worker_threads");
const server = require("node:http").createServer((_request, response) => response.end("ok"));
parentPort.on("message", (held) => {
  const flag = new Int32Array(workerData);
  Atomics.store(flag, 0, 1);
  Atomics.wait(flag, 1, 0, held);
});
server.listen({ port: 0, host: "127.0.0.1", backlog: 1 }, () => parentPort.postMessage(server.address().port));
`;
const HELD_MS = 700;
const FILLERS = 4;

async function slowServer() {
  const shared = new SharedArrayBuffer(8);
  const worker = new Worker(SERVER, { eval: true, workerData: shared });
  const [port] = (await once(worker, "message")) as [number];
  const fillers: Socket[] = [];
  return {
    port,
    /** Holds the accepts and takes the room, so a connect made now waits. */
    async hold() {
      worker.postMessage(HELD_MS);
      const flag = new Int32Array(shared);
      while (Atomics.load(flag, 0) === 0) await new Promise((resolve) => setImmediate(resolve));
      for (let n = 0; n < FILLERS; n += 1) {
        const filler = connect({ port, host: "127.0.0.1" });
        filler.on("error", () => undefined);
        fillers.push(filler);
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    },
    async close() {
      for (const filler of fillers) filler.destroy();
      await worker.terminate();
    },
  };
}

describe("a connect that the first address answers slowly", () => {
  // The second address leads nowhere (nothing listens on it), as an IPv6 address does on a host with no route for it.
  it("is waited for, and not given up for the next address", async () => {
    const server = await slowServer();
    const operator = createOperatorPolicy({
      allowCidrs: ["127.0.0.0/8"],
      ports: [server.port],
      schemes: ["http:"],
      lookup: async () => [
        { address: "127.0.0.1", family: 4 },
        { address: "127.0.0.2", family: 4 },
      ],
    });
    try {
      await server.hold();
      // A total with no room for the one retry a connect timeout gets: the first connect alone is what answers.
      const answer = await egressFetch(
        { url: `http://slow.test:${server.port}/`, timeoutMs: 6_000 },
        { request: { kind: "provider", egressHosts: ["slow.test"] }, operator },
      );
      expect(answer.status).toBe(200);
    } finally {
      await closeEgress(operator);
      await server.close();
    }
  });
});
