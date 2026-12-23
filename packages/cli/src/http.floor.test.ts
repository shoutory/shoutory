import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import { terminal, workspace } from "../test/support/terminal.js";
import { runCli } from "./cli.js";
import { sendWrite, systemTransport } from "./http.js";

const open: Server[] = [];
afterEach(() => {
  for (const server of open.splice(0)) {
    server.closeAllConnections();
    server.close();
  }
});

async function serve(answer: (response: ServerResponse) => void = (response) => response.end("{}")) {
  const server = createServer((request, response) => {
    request.resume();
    answer(response);
  });
  open.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

describe("S a write whose first try got no answer", () => {
  it.each(["idempotency_key_in_flight", "in_flight", "idempotency_key_consumed"])(
    "S is unknown, not refused, when the next try answers %s",
    async (reason) => {
      let tries = 0;
      const transport: typeof fetch = async () => {
        tries += 1;
        if (tries === 1) throw new TypeError("fetch failed", { cause: { code: "ECONNRESET" } });
        const error = { code: "conflict", message: "It conflicts.", details: { reason } };
        return Response.json({ error }, { status: 409 });
      };
      const api = { server: new URL("https://example.test"), transport };
      const write = { sleep: async () => undefined, look: "there" };
      await expect(sendWrite(api, { method: "POST", path: "/x" }, write)).rejects.toMatchObject({
        details: expect.arrayContaining([expect.stringContaining("It may have gone through")]),
      });
    },
  );
});

describe("plain http", () => {
  it.each([
    [
      "a switch of protocols",
      (response: ServerResponse) =>
        void response.socket?.end(
          "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: x\r\n\r\n",
        ),
    ],
    ["a close with no answer", (response: ServerResponse) => void response.socket?.destroy()],
    ["a redirect", (response: ServerResponse) => void response.writeHead(302, { location: "/b" }).end()],
  ])("fails as a TypeError on %s", async (_name, answer) => {
    const server = await serve(answer);
    await expect(systemTransport(server.url, { redirect: "error" })).rejects.toBeInstanceOf(TypeError);
  });

  const brokenOff = (response: ServerResponse) => {
    response.writeHead(200, { "content-type": "application/json", "content-length": "1000" });
    response.write('{"data"', () => response.socket?.destroy());
  };

  it.each([
    ["a read", ["channels", "list"], "the server's answer could not be read"],
    ["a write", ["posts", "unschedule", workspace], "It may have gone through"],
  ])("says of an answer that breaks off what it means for %s", async (_name, command, words) => {
    const { url } = await serve(brokenOff);
    const env = { SHOUTORY_API_KEY: "shy_envkey1", SHOUTORY_SERVER: url };
    const { deps, written } = terminal(tmpdir(), { env, transport: systemTransport });
    await expect(runCli([...command, "--workspace", workspace], deps)).resolves.not.toBe(0);
    expect(written.stderr).toContain(words);
  });

  it("fails a refused connection as never sent and an unanswered one as a TimeoutError", async () => {
    const silent = await serve(() => undefined);
    const signal = AbortSignal.timeout(100);
    await expect(systemTransport(silent.url, { signal })).rejects.toMatchObject({ name: "TimeoutError" });
    await expect(systemTransport("http://127.0.0.1:1")).rejects.toMatchObject({ cause: expect.anything() });
  });
});
