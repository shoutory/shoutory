import { describe, expect, it } from "vitest";
import { networkUses } from "./network-scan.js";

// The banned words are joined here so this file never matches the repository's own scan.
const word = (...parts: string[]): string => parts.join("");
const FETCH = word("fe", "tch");

const FLAGGED: readonly (readonly [string, string])[] = [
  ["an axios import", `import axios from "axios";\n`],
  ["a got require", `const got = require("got");\n`],
  ["a client package subpath import", `import send from "node-${FETCH}/lib/x";\n`],
  ["a fetch call", `const r = await ${FETCH}("https://example.test");\n`],
  ["globalThis fetch", `await globalThis.${FETCH}(url);\n`],
  ["the global fetch passed as a value", `const deps = { ${FETCH} };\n`],
  ["the global fetch passed as an argument", `createThing(${FETCH}, config);\n`],
  ["an undici import", `import { request } from "undici";\n`],
  ["an undici require", `const u = require("undici");\n`],
  ["a node:http request import", `import { request } from "node:http";\n`],
  ["a node:http get import", `import { get } from "node:http";\n`],
  ["an https request call", `import https from "node:https";\nhttps.request(options);\n`],
  ["a net connect call", `import net from "node:net";\nnet.connect(80, host);\n`],
  ["a tls connect call", `import tls from "node:tls";\ntls.connect(443, host);\n`],
  ["a dns resolveTxt call", `import dns from "node:dns";\ndns.resolveTxt(name, cb);\n`],
  ["a dns promises import", `import { resolveTxt } from "node:dns/promises";\n`],
  ["a new Resolver", `import { Resolver } from "node:dns/promises";\nnew Resolver().resolveTxt(name);\n`],
  ["a websocket", `const socket = new WebSocket(url);\n`],
  ["a default import of https", `import https from "node:https";\n`],
  ["a namespace import of net", `import * as net from "node:net";\n`],
  ["a bare module name", `import { connect } from "net";\n`],
  ["an Agent import from http", `import { Agent } from "node:http";\n`],
  ["a Socket import from net", `import { Socket } from "node:net";\n`],
  ["an aliased import from http", `import { createServer, request as send } from "node:http";\n`],
  ["a side-effect import of http", `import "node:http";\n`],
  ["a re-export from tls", `export { connect } from "node:tls";\n`],
  ["a dgram import", `import { createSocket } from "node:dgram";\n`],
  ["an http2 import", `import { connect } from "node:http2";\n`],
  ["a dynamic import of https", `const https = await import("node:https");\n`],
  ["a require of tls", `const tls = require("node:tls");\n`],
  ["a destructured require of net", `const { createConnection } = require("net");\n`],
  ["global.fetch", `await global.${FETCH}(url);\n`],
  ["self.fetch", `await self.${FETCH}(url);\n`],
  ["window.fetch", `await window.${FETCH}(url);\n`],
  ["globalThis by index", `await globalThis["${FETCH}"](url);\n`],
  ["fetch as a destructured name", `const { ${FETCH} } = globalThis;\n`],
  ["fetch destructured under another name", `const { ${FETCH}: send } = globalThis;\n`],
  ["fetch in a ternary", `const send = ok ? ${FETCH} : other;\n`],
  ["a // inside a string before the call", `const s = "a//b"; await ${FETCH}(url);\n`],
  ["a /* inside a string before the call", `const s = "/*"; await ${FETCH}(url); const e = "*/";\n`],
  ["a // inside a template before the call", `const s = \`//\`; await ${FETCH}(url);\n`],
  ["a // inside a regex before the call", `const r = /\\/\\//; await ${FETCH}(url);\n`],
  ["a call inside a template expression", `const s = \`\${await ${FETCH}(url)}\`;\n`],
];

const SPARED: readonly (readonly [string, string])[] = [
  ["a type-only import of http", `import type { Server } from "node:http";\n`],
  ["a type-only import of net", `import type { LookupFunction } from "node:net";\n`],
  ["isIP and BlockList", `import { BlockList, isIP } from "node:net";\nisIP("1.2.3.4");\n`],
  ["createServer from node:http", `import { createServer } from "node:http";\n`],
  [
    "every allowed binding, with an inline type and an alias",
    `import { type Server, createServer as make } from "node:http";\nimport { isIPv4, isIPv6, SocketAddress } from "net";\n`,
  ],
  ["a type-only default import of https", `import type https from "node:https";\n`],
  [
    "a property key after a comma",
    `const h = { port: 1, ${FETCH}: handler };\nconst k = {\n  ${FETCH}: handler,\n};\n`,
  ],
  ["the word after a string with a comment marker", `const s = "a//b"; // ${FETCH}(url) in a comment\n`],
  ["the egress client by name", `await egressFetch(req, policy);\n`],
  ["typeof fetch in a type position", `readonly ${FETCH}: typeof ${FETCH};\n`],
  ["the word in a string", `h("sec-${FETCH}-site"); throw new TypeError("${FETCH} failed");\n`],
  ["a member named fetch", `return app.${FETCH}(request);\n`],
  ["a property key named fetch", `const h = { ${FETCH}: handler };\n`],
  ["a comment that names fetch", `// never call ${FETCH}( here\n/* globalThis.${FETCH} */\n`],
];

describe("the network scan", () => {
  it.each(FLAGGED)("flags %s", (_title, source) => {
    expect(networkUses(source)).not.toEqual([]);
  });

  it.each(SPARED)("spares %s", (_title, source) => {
    expect(networkUses(source)).toEqual([]);
  });
});
