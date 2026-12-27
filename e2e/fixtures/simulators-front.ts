// The front end's own broken connections, one line each: the time and the error's code, never an address, a header or
// a byte of what was sent. No imports from the repository, so Node can load this file as it is.
import type { Server } from "node:http";
import type { Duplex } from "node:stream";

export function noteBrokenConnections(server: Server, print: (line: string) => void): void {
  const note = (event: string, error: NodeJS.ErrnoException) =>
    print(`${new Date().toISOString()} ${event} ${error.code ?? error.name}\n`);
  server.on("tlsClientError", (error) => note("tlsClientError", error));
  // Listening here takes Node's own handling away: a request it cannot parse is still answered, and every one closed.
  server.on("clientError", (error: NodeJS.ErrnoException, socket: Duplex) => {
    note("clientError", error);
    if (error.code?.startsWith("HPE_") && socket.writable) {
      socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
    }
    socket.destroy(error);
  });
}
