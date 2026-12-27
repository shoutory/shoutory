import { strict as assert } from "node:assert";
import { connect, createServer } from "node:net";
import { test } from "node:test";
import { startBrowserProxy } from "../../../../e2e/support/browser-proxy.ts";

const listening = (server) => new Promise((done) => server.once("listening", done));

// What the proxy answers to a tunnel asked for `host`, and what comes back through it.
function tunnel(port, host, sent) {
  return new Promise((done, failed) => {
    let heard = "";
    const socket = connect(port, "127.0.0.1", () => {
      socket.write(`CONNECT ${host}:443 HTTP/1.1\r\nHost: ${host}:443\r\n\r\n`);
    });
    socket.on("data", (chunk) => {
      const first = heard === "";
      heard += chunk;
      if (first && heard.includes(" 200 ")) socket.write(sent);
      if (heard.includes(`back:${sent}`)) socket.end();
    });
    socket.on("close", () => done(heard));
    socket.on("error", failed);
  });
}

test("a served name is tunnelled to the stack's port, and no other name goes anywhere", async (t) => {
  const stack = createServer((socket) => socket.on("data", (chunk) => socket.write(`back:${chunk}`)));
  stack.listen(0, "127.0.0.1");
  await listening(stack);
  const proxy = startBrowserProxy(["app.shoutory.test"], stack.address().port, () => undefined, 0);
  await listening(proxy.server);
  t.after(() => {
    proxy.stop();
    stack.close();
  });
  const { port } = proxy.server.address();
  assert.match(await tunnel(port, "app.shoutory.test", "hello"), /200 [\s\S]*back:hello/);
  const refused = await tunnel(port, "example.org", "hello");
  assert.match(refused, /^HTTP\/1\.1 502/);
  assert.doesNotMatch(refused, /back:/);
});

// What the stack's side does with the bytes of a tunnel, and the line the proxy owes for it between the time and the
// tunnel's life.
const BROKEN = [
  ["the stack ends it unanswered", (socket) => socket.end(), "stack error=none sent=5 back=0"],
  ["the stack ends it after a byte came back", (socket) => socket.end("x"), "stack error=none sent=5 back=1"],
  ["the stack resets it", (socket) => socket.resetAndDestroy(), "stack error=ECONNRESET sent=5 back=0"],
];

const UNREACHED = ["nothing listens", undefined, "stack error=ECONNREFUSED sent=0 back=0"];

for (const [title, answer, rest] of [...BROKEN, UNREACHED]) {
  test(`a tunnel leaves one line when ${title}`, async (t) => {
    const stack = createServer((socket) => socket.once("data", () => answer(socket)));
    stack.listen(0, "127.0.0.1");
    await listening(stack);
    const target = stack.address().port;
    if (!answer) stack.close();
    const lines = [];
    let noted;
    const first = new Promise((done) => (noted = done));
    const note = (line) => noted(lines.push(line));
    const proxy = startBrowserProxy(["app.shoutory.test"], target, note, 0);
    await listening(proxy.server);
    t.after(() => {
      proxy.stop();
      if (answer) stack.close();
    });
    await tunnel(proxy.server.address().port, "app.shoutory.test", "hello").catch((error) => {
      assert.equal(error.code, "ECONNRESET");
    });
    await first;
    assert.equal(lines.length, 1);
    const [time, ...said] = lines[0].split(" ");
    assert.equal(new Date(time).toISOString(), time);
    assert.match(said.pop(), /^ms=\d+\n$/);
    assert.equal(said.join(" "), `app.shoutory.test closed-first=${rest}`);
  });
}

// A browser that does not answer the stack's goodbye keeps its own half open, so the line cannot wait for it.
test("a tunnel the stack ends is named while the browser still holds its side", async (t) => {
  const stack = createServer((socket) => socket.once("data", () => socket.end("x")));
  stack.listen(0, "127.0.0.1");
  await listening(stack);
  let noted;
  const first = new Promise((done) => (noted = done));
  const proxy = startBrowserProxy(["app.shoutory.test"], stack.address().port, noted, 0);
  await listening(proxy.server);
  const held = connect({ port: proxy.server.address().port, host: "127.0.0.1", allowHalfOpen: true }, () =>
    held.write("CONNECT app.shoutory.test:443 HTTP/1.1\r\n\r\n"),
  );
  held.once("data", () => held.write("hello"));
  t.after(() => {
    held.destroy();
    proxy.stop();
    stack.close();
  });
  assert.match(await first, / closed-first=stack error=none sent=5 back=1 ms=\d+\n$/);
});

test("a tunnel the browser leaves before a byte came back is named, and an answered one is not", async (t) => {
  const stack = createServer((socket) => socket.on("data", (chunk) => socket.write(`back:${chunk}`)));
  stack.listen(0, "127.0.0.1");
  await listening(stack);
  const lines = [];
  let noted;
  const first = new Promise((done) => (noted = done));
  const note = (line) => noted(lines.push(line));
  const proxy = startBrowserProxy(["app.shoutory.test"], stack.address().port, note, 0);
  await listening(proxy.server);
  t.after(() => {
    proxy.stop();
    stack.close();
  });
  const { port } = proxy.server.address();
  await tunnel(port, "app.shoutory.test", "hello");
  const left = connect(port, "127.0.0.1", () => left.write("CONNECT app.shoutory.test:443 HTTP/1.1\r\n\r\n"));
  left.once("data", () => left.end());
  await first;
  assert.equal(lines.length, 1);
  assert.match(lines[0], / app\.shoutory\.test closed-first=browser error=none sent=0 back=0 ms=\d+\n$/);
});
