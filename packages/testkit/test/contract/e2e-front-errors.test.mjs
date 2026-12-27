import { strict as assert } from "node:assert";
import { createServer as createPlain } from "node:http";
import { createServer as createSecure } from "node:https";
import { connect } from "node:net";
import { test } from "node:test";
import { noteBrokenConnections } from "../../../../e2e/fixtures/simulators-front.ts";

// What a client hears back before the server closes on it.
function heardBack(port, sent) {
  return new Promise((done) => {
    let heard = "";
    const socket = connect(port, "127.0.0.1", () => socket.write(sent));
    socket.on("data", (chunk) => (heard += chunk));
    socket.on("error", () => undefined);
    socket.on("close", () => done(heard));
  });
}

const CASES = [
  {
    title: "bytes that are no request",
    server: () => createPlain(),
    sent: "secret-in-the-bytes\r\n\r\n",
    answered: /^HTTP\/1\.1 400 /,
    lines: [/^clientError HPE_[A-Z_]+$/],
  },
  {
    title: "a handshake that is none",
    server: () => createSecure(),
    sent: "GET /secret-in-the-bytes HTTP/1.1\r\n\r\n",
    answered: /^$/,
    lines: [/^clientError ERR_SSL_[A-Z_]+$/, /^tlsClientError ERR_SSL_[A-Z_]+$/],
  },
];

for (const { title, server: create, sent, answered, lines } of CASES) {
  test(`the front end names ${title} by its code alone and closes it`, async (t) => {
    const server = create();
    const printed = [];
    noteBrokenConnections(server, (line) => printed.push(line));
    await new Promise((done) => server.listen(0, "127.0.0.1", done));
    t.after(() => server.close());
    assert.match(await heardBack(server.address().port, sent), answered);
    assert.equal(printed.length, lines.length);
    printed.forEach((line, at) => {
      const [time, ...said] = line.split(" ");
      assert.equal(new Date(time).toISOString(), time);
      assert.match(said.join(" ").replace(/\n$/, ""), lines[at]);
    });
    assert.doesNotMatch(printed.join(""), /secret|127\.0\.0\.1/);
  });
}
