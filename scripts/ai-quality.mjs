// Judges the writing assistant with a real model. Build first (`pnpm build`), then run from the repository root;
// `docs/self-host/ai-quality.md` says how and what a pass means.
//
//   node scripts/ai-quality.mjs --provider <kind> --model <id> [--rubric-model <id>] --credentials <file> --written-yes <text>
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { outsideRepository } from "./live-paths.mjs";

const root = new URL("../", import.meta.url);
const load = (path) => import(new URL(path, root).href);
const { runQualityCommand } = await load("packages/ai/testing/quality-command.ts");
const { unstoredKeyClient } = await load("packages/ai/dist/key-use.js");
const { aiFetchFor } = await load("apps/api/dist/ai/egress.js");
const { AI_CALL_LIMITS } = await load("apps/api/dist/ai/call.js");
const { egressFetch } = await load("packages/provider-sdk/dist/egress/client.js");
const { createOperatorPolicy } = await load("packages/provider-sdk/dist/egress/policy.js");
const { SealedSecret } = await load("packages/core/dist/crypto/envelope.js");

const fail = (message) => {
  console.error(message);
  process.exit(2);
};

// A parser's own message quotes the text it could not read, which here holds the key.
function readKey(path) {
  const text = readFileSync(outsideRepository(path, "--credentials", fail), "utf8");
  let held;
  try {
    held = JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) return fail("the --credentials file is not valid JSON");
    throw error;
  }
  const key = held?.apiKey;
  // A header takes no line break, and the error that says so quotes the whole value.
  if (typeof key !== "string" || key === "" || /[\p{Cc}\u2028\u2029]/u.test(key))
    return fail("the --credentials file needs apiKey, one line of text");
  return key;
}

// The product's own road out: the same client, address list and egress rules as a call of the app.
function clientFor({ provider, server, allowCidrs }, key) {
  const ai = {
    egress: egressFetch,
    operator: createOperatorPolicy({ allowCidrs: [...allowCidrs] }),
    localServers: server && allowCidrs.length > 0 ? [server.origin] : [],
  };
  const entry = server && {
    scheme: server.protocol.slice(0, -1),
    host: server.hostname,
    port: Number(server.port || (server.protocol === "http:" ? 80 : 443)),
    basePath: server.pathname.replace(/\/+$/, ""),
  };
  return unstoredKeyClient(provider, entry ?? null, new SealedSecret(key), aiFetchFor(ai, AI_CALL_LIMITS));
}

const migrations = new URL("packages/db/migrations/", root);
const priceSql = readdirSync(migrations)
  .filter((name) => name.endsWith(".sql"))
  .sort()
  .map((name) => readFileSync(new URL(name, migrations), "utf8"))
  .flatMap((sql) => sql.match(/INSERT INTO app\.ai_model_profiles[\s\S]*?;/g) ?? [])
  .join("\n");

process.exitCode = await runQualityCommand(process.argv.slice(2), {
  ci: process.env.CI,
  log: (line) => console.log(line),
  readKey,
  clientFor,
  priceSql,
  reportDir: fileURLToPath(new URL(".artifacts/", root)),
  now: () => new Date(),
});
