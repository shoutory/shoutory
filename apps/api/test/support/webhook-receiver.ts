import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingHttpHeaders } from "node:http";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

// A receiver on the loopback address with a certificate from a CA made for this run. A host without openssl fails
// the test: the check of the name a certificate is for is never skipped.
export interface Certificates {
  readonly ca: string;
  readonly of: (host: string) => { key: string; cert: string };
  readonly remove: () => void;
}

export function makeCertificates(): Certificates {
  const dir = mkdtempSync(join(tmpdir(), "webhook-ca-"));
  const file = (name: string) => join(dir, name);
  const openssl = (...args: string[]) => void execFileSync("openssl", args, { stdio: "pipe" });
  const newKey = ["-newkey", "rsa:2048", "-nodes"];
  openssl(
    ...["req", "-x509", ...newKey, "-keyout", file("ca.key"), "-out", file("ca.pem"), "-days", "2"],
    ...["-subj", "/CN=webhook-test-ca", "-addext", "keyUsage=critical,keyCertSign"],
  );
  return {
    ca: readFileSync(file("ca.pem"), "utf8"),
    of(host) {
      openssl(
        "req",
        ...newKey,
        "-keyout",
        file("leaf.key"),
        "-out",
        file("leaf.csr"),
        "-subj",
        `/CN=${host}`,
      );
      writeFileSync(file("leaf.ext"), `subjectAltName=DNS:${host}\n`);
      openssl(
        ...["x509", "-req", "-in", file("leaf.csr"), "-CA", file("ca.pem"), "-CAkey", file("ca.key")],
        ...["-CAcreateserial", "-days", "2", "-extfile", file("leaf.ext"), "-out", file("leaf.pem")],
      );
      return { key: readFileSync(file("leaf.key"), "utf8"), cert: readFileSync(file("leaf.pem"), "utf8") };
    },
    remove: () => rmSync(dir, { recursive: true, force: true }),
  };
}

export interface Received {
  readonly path: string;
  readonly servername: string;
  readonly headers: IncomingHttpHeaders;
  readonly body: Buffer;
}

export interface Receiver {
  readonly port: number;
  readonly received: Received[];
  answer: { status: number; headers: Record<string, string>; body?: string; delayMs?: number };
  close(): Promise<void>;
}

export async function startReceiver(certificate: { key: string; cert: string }): Promise<Receiver> {
  const received: Received[] = [];
  const server = createServer(certificate, (request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const socket = request.socket as { servername?: string | false };
      received.push({
        path: request.url ?? "",
        servername: socket.servername || "",
        headers: request.headers,
        body: Buffer.concat(chunks),
      });
      const { status, headers, body, delayMs } = receiver.answer;
      setTimeout(() => response.writeHead(status, headers).end(body), delayMs ?? 0).unref();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const receiver: Receiver = {
    port: (server.address() as AddressInfo).port,
    received,
    answer: { status: 200, headers: {} },
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
  return receiver;
}
