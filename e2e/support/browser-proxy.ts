// Firefox and WebKit take none of Chromium's resolver rules, so their pages reach the simulators through this proxy: it
// sends the names the run serves to the published port and refuses every other one, as the rules do. The app's own name
// goes around it.
import { createServer, type Server } from "node:http";
import { connect, type Socket } from "node:net";

export const PROXY_PORT = 3129;
const REFUSED = "HTTP/1.1 502 Bad Gateway\r\n\r\n";
const OPENED = "HTTP/1.1 200 Connection Established\r\n\r\n";

// One line for a tunnel that broke, never answered or was closed by the stack first: the name, the counts and how long
// it lived, never a byte that went through it. It is written when the stack's side closes: a browser may hold its own.
function noteBroken(name: string, client: Socket, upstream: Socket, note: (line: string) => void): void {
  const opened = performance.now();
  let first: "browser" | "stack" | undefined;
  let code: string | undefined;
  for (const [socket, side] of [
    [client, "browser"],
    [upstream, "stack"],
  ] as const) {
    const gone = () => (first ??= side);
    socket.once("end", gone);
    socket.once("error", (error: NodeJS.ErrnoException) => {
      gone();
      code ??= error.code ?? error.name;
    });
    socket.once("close", gone);
  }
  upstream.once("close", () => {
    if (code === undefined && first !== "stack" && upstream.bytesRead > 0) return;
    const counts = `sent=${upstream.bytesWritten} back=${upstream.bytesRead}`;
    const life = `ms=${Math.round(performance.now() - opened)}`;
    note(
      `${new Date().toISOString()} ${name} closed-first=${first} error=${code ?? "none"} ${counts} ${life}\n`,
    );
  });
}

export function startBrowserProxy(
  hosts: readonly string[],
  target: number,
  note: (line: string) => void,
  port: number = PROXY_PORT,
): { readonly server: Server; stop(): void } {
  const served = new Set(hosts);
  const open = new Set<Socket>();
  const server = createServer((_request, answer) => void answer.writeHead(502).end());
  server.on("connect", (request, client: Socket, head: Buffer) => {
    const name = (request.url ?? "").split(":")[0] ?? "";
    if (!served.has(name)) return void client.end(REFUSED);
    const upstream = connect(target, "127.0.0.1", () => {
      client.write(OPENED);
      upstream.write(head);
      client.pipe(upstream).pipe(client);
    });
    noteBroken(name, client, upstream, note);
    // Either end may drop a tunnel at any moment; the other one goes with it.
    for (const [socket, other] of [
      [client, upstream],
      [upstream, client],
    ] as const) {
      open.add(socket);
      socket.on("error", () => other.destroy());
      socket.on("close", () => open.delete(socket));
    }
  });
  server.listen(port, "127.0.0.1");
  return {
    server,
    stop() {
      for (const socket of open) socket.destroy();
      server.close();
    },
  };
}
