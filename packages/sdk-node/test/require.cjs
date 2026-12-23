// Run beside an installed tarball on the oldest Node the package supports: a CommonJS program requires the client and
// makes one call.
const assert = require("node:assert/strict");
const { createServer } = require("node:http");
const { Shoutory } = require("@shoutory/sdk-node");

const server = createServer((request, response) => {
  assert.equal(request.headers.authorization, "Bearer sk-test");
  response.setHeader("content-type", "application/json");
  response.end(JSON.stringify({ data: { path: request.url } }));
});

server.listen(0, "127.0.0.1", async () => {
  try {
    const url = `http://127.0.0.1:${server.address().port}`;
    const client = new Shoutory({ server: url, apiKey: "sk-test" });
    assert.deepEqual(await client.getMe(), { data: { path: "/api/v1/me" } });
    process.stdout.write(`required and called on Node ${process.versions.node}\n`);
  } finally {
    server.close();
  }
});
