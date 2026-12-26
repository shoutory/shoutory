// Measurement only: an HTTPS receiver of webhooks, run in a container of its own with the run's test certificate. `signed`
// answers 200 and writes each delivery to its log, so the harness can check the signature with the endpoint's secret.
// `silent` accepts, reads and never answers, and writes how many connections are open each time that changes.
import { readFileSync } from "node:fs";
import { createServer } from "node:https";

const silent = process.argv[2] === "silent";
const say = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);

const server = createServer(
  { key: readFileSync("/sim/server.key"), cert: readFileSync("/sim/server.pem") },
  (request, response) => {
    if (silent) return void request.resume();
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (piece) => {
      body += piece;
    });
    request.on("end", () => {
      say({ at: Date.now(), signature: request.headers["shoutory-signature"], body });
      response.writeHead(200).end();
    });
  },
);

let open = 0;
if (silent) {
  // Node would end a request it got no whole answer for after five minutes.
  server.requestTimeout = 0;
  server.on("secureConnection", (socket) => {
    open += 1;
    say({ open });
    socket.on("close", () => {
      open -= 1;
      say({ open });
    });
  });
}

server.listen(443, "0.0.0.0");
