import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";

const root = path.join(import.meta.dirname, "../../../..");
const at = (...parts) => path.join(root, ...parts);
const reasons = at("packages/core/src/reasons");

const load = (file) => import(pathToFileURL(file).href);
const { REASONS, FIX_PAGES } = await load(path.join(reasons, "catalog.ts"));
const { errorCodeSchema } = await load(at("packages/core/src/errors/codes.ts"));
// One file for each language; a missing file holds no text, so the rows below name what is missing.
const textsOf = async (language) => {
  const file = path.join(reasons, `${language}.ts`);
  return existsSync(file) ? (await load(file)).TEXTS : {};
};
const en = await textsOf("en");
const ar = await textsOf("ar");

const sources = (dir) =>
  readdirSync(dir, { recursive: true })
    .filter((name) => /\.ts$/.test(name) && !/\.test\.ts$/.test(name))
    .map((name) => readFileSync(path.join(dir, name), "utf8"));
const migrations = readdirSync(at("packages/db/migrations"))
  .filter((name) => name.endsWith(".sql"))
  .map((name) => readFileSync(at("packages/db/migrations", name), "utf8"))
  .join("\n");
const api = sources(at("apps/api/src"));
// The catalogue itself names every code, so it is no proof that one is used.
const core = readdirSync(at("packages/core/src"), { recursive: true })
  .filter((name) => /\.ts$/.test(name) && !/\.test\.ts$/.test(name) && !name.startsWith("reasons"))
  .map((name) => readFileSync(at("packages/core/src", name), "utf8"));

const found = (text, pattern) => [...text.matchAll(pattern)].map((match) => match[1]);

const RAISED = /RAISE EXCEPTION '(?:%|[a-z0-9_]+): ([a-z0-9_]+)'[^;]*?ERRCODE = '(?:SH4\d\d|53400|54000)'/g;
const raised = found(migrations, RAISED);

// The values the ledger's check lets an operation store, state by state.
const stored = migrations
  .split("\n")
  .filter((line) => /^\s*WHEN '\w+'::text THEN .*\(reason_code = /.test(line))
  .flatMap((line) => found(line.slice(line.indexOf("(reason_code = ")), /'(\w+)'::text/g));

// A reason the server writes into an error is typed as a catalogue code, so the compiler holds those. What it cannot
// see is named here.
// A reason an import row's check builds from an issue's field and code.
const COMPOSED = ["parts_too_long", "media_empty"];
// A guard of company sign-in, not a reason: the sign-in ends in its one neutral failure.
const SIGN_IN_GUARDS = { refused: "sso_identity_bind" };

// A file's reject reason is keyed file.<code>.
const validator = readFileSync(at("packages/core/src/posts/validate.ts"), "utf8");
const rejected = found(
  /REJECT_REASONS = \[([\s\S]*?)\] as const/.exec(
    readFileSync(at("packages/core/src/media/media.ts"), "utf8"),
  )[1],
  /"(\w+)"/g,
).map((reason) => `file.${reason}`);

// A validation issue is keyed <field>.<code>, read from the calls of issue(code, field). A settings code is built from
// a template, and a code held in a variable is one of the schedule's: those no call names.
const writers = [validator, ...api].join("\n");
const issueCodes = found(/type IssueCode =([^;]*);/.exec(validator)[1], /"(\w+)"/g);
const calls = [...writers.matchAll(/(?<![.\w])issue\(\s*([^()]*?),\s*(`settings\.|"\w+"|field\b)/g)];
const named = calls.flatMap(([, first]) => found(first, /"(\w+)"/g));
const messageFields = found(/const field = ([^;]*);/.exec(validator)[1], /"([a-z]+)"/g);
const codesOf = (first) => {
  const literal = found(first, /"(\w+)"/g);
  if (literal.length > 0) return literal;
  const settings = first.startsWith("`settings_");
  return issueCodes.filter((code) => code.startsWith("settings_") === settings && !named.includes(code));
};
const issues = calls.flatMap(([, first, second]) => {
  const fields = second === "field" ? messageFields : [second.replace(/["`.]/g, "")];
  return fields.flatMap((field) => codesOf(first).map((code) => `${field}.${code}`));
});

// Values the database allows and nothing writes yet, so they have no words. Writing one turns the check below red.
const jobs = sources(at("apps/api/src/jobs/media")).join("\n");
const unconstrained = migrations
  .split("\n")
  .filter((line) => !/CHECK \(|\(reason_code = |THEN 'policy'|convert_to\('quota'/.test(line));
const ledger = [...unconstrained, ...api].join("\n");
const NEVER_WRITTEN = {
  policy: ledger,
  quota: ledger,
  entitlement: ledger,
  capability_withdrawn: ledger,
  awaiting_user_action: ledger,
  "file.infected": jobs,
  "file.too_many": jobs,
};
const writes = (text, code) => new RegExp(`["']${code.replace("file.", "")}["']`).test(text);

const emitted = [...new Set([...raised, ...stored, ...rejected, ...issues])]
  .filter((code) => !Object.hasOwn(NEVER_WRITTEN, code) && !Object.hasOwn(SIGN_IN_GUARDS, code))
  .sort();
const codes = errorCodeSchema.options;
const without = (wanted, entries) => wanted.filter((code) => !Object.hasOwn(entries, code));

const filled = (text) => typeof text === "string" && text.trim() !== "";
const lacking = (entries, english, arabic) =>
  Object.entries(entries).flatMap(([code, entry]) => {
    const texts = [english[code], arabic[code]];
    const worded = texts.every((text) => filled(text?.message) && filled(text?.next_step));
    const paged = Object.hasOwn(entry, "fix") && (entry.fix === null || FIX_PAGES.includes(entry.fix));
    return worded && paged ? [] : [code];
  });

// A code nothing raises, writes or announces, and that names no error code.
const everywhere = [migrations, ...api, ...core].join("\n");
const unused = (entries) =>
  Object.entries(entries)
    .filter(([code, entry]) => !entry.event && !codes.includes(code) && !emitted.includes(code))
    .filter(([code]) => !COMPOSED.includes(code))
    .filter(([code]) => !new RegExp(`["']${code}["']`).test(everywhere))
    .map(([code]) => code);

describe("the reason catalogue", () => {
  it("reads the reasons from the migrations, the stored values and the API", () => {
    assert.ok(api.length >= 100, "the API sources were not found");
    assert.ok(core.length >= 50, "the core sources were not found");
    assert.ok(raised.includes("last_owner"), "a raised reason");
    assert.ok(stored.includes("send_refused") && stored.includes("restored"), "a stored reason");
    assert.ok(rejected.includes("file.corrupt"), "a file's reject reason");
    for (const key of ["parts.too_long", "settings.settings_type", "local_due.in_the_past"]) {
      assert.ok(issues.includes(key), `the issue ${key}`);
    }
  });

  it("finds a code that has no entry", () => {
    assert.deepEqual(without(["made_up", ...Object.keys(REASONS)], REASONS), ["made_up"]);
  });

  it("has an entry for every reason the code can emit", () => {
    assert.deepEqual(without(emitted, REASONS), []);
  });

  it("still writes none of the values that have no words", () => {
    assert.ok(writes("SELECT fail('quota')", "quota"), "a written value is seen");
    const found = Object.entries(NEVER_WRITTEN).filter(([code, text]) => writes(text, code));
    assert.deepEqual(
      found.map(([code]) => code),
      [],
    );
  });

  it("lists a sign-in guard only while its one function raises it", () => {
    for (const [code, name] of Object.entries(SIGN_IN_GUARDS)) {
      const said = found(migrations, new RegExp(`RAISE EXCEPTION '(\\w+): ${code}'[^;]*?'SH4`, "g"));
      assert.deepEqual([...new Set(said)], [name]);
    }
  });

  it("has an entry for every closed error code, for a refusal with no reason", () => {
    assert.deepEqual(without(codes, REASONS), []);
  });

  it("gives every entry a message and a next step in both languages, and a page or none", () => {
    assert.deepEqual(lacking(REASONS, en, ar), []);
  });

  it("holds no entry that nothing emits, and no text without an entry", () => {
    assert.deepEqual(unused(REASONS), []);
    assert.deepEqual(without(Object.keys({ ...en, ...ar }), REASONS), []);
    assert.deepEqual(Object.keys(ar).sort(), Object.keys(REASONS).sort());
    assert.deepEqual(Object.keys(en).sort(), Object.keys(REASONS).sort());
  });
});

const TOOL_LIST = /const TOOL_NAMES = \[([\s\S]*?)\]/.exec(
  readFileSync(at("apps/api/src/mcp/tool.ts"), "utf8"),
)[1];
const tools = found(TOOL_LIST, /"(\w+)"/g);
// The arguments a step names beside its tool.
const ARGUMENTS = ["require_approval", "workspace_id"];
const unknownTools = (texts) =>
  Object.values(texts)
    .flatMap((text) => (text.agent_next_step ?? "").match(/\b[a-z]+(?:_[a-z]+)+\b/g) ?? [])
    .filter((word) => !tools.includes(word) && !ARGUMENTS.includes(word));

const arabicFaults = (arabic) =>
  Object.entries(arabic).flatMap(([code, texts]) =>
    Object.entries(texts)
      .filter(([, text]) => !/\p{Script=Arabic}/u.test(text))
      .concat(Object.entries(texts).filter(([, text]) => /[A-Za-z][:/]+$/.test(text)))
      .map(([field]) => `${code}.${field}`),
  );

describe("the words of the catalogue", () => {
  it("finds a tool that does not exist in an agent's next step", () => {
    assert.ok(tools.includes("list_channels"));
    const planted = { a: { agent_next_step: "Call list_channels, then fix_channel." } };
    assert.deepEqual(unknownTools(planted), ["fix_channel"]);
  });

  it("names only an argument a tool declares", () => {
    const inputs = readFileSync(at("apps/api/src/mcp/tools-posts.ts"), "utf8");
    const undeclared = ARGUMENTS.filter((name) => !new RegExp(`^  ${name}: `, "m").test(inputs));
    assert.deepEqual(undeclared, []);
  });

  it("names only tools that exist in every agent's next step", () => {
    assert.ok(Object.keys(en).length > 0, "the English file holds texts");
    assert.deepEqual(unknownTools(en), []);
  });

  it("finds an Arabic text left in English or ending in a loose Latin mark", () => {
    const planted = { a: { message: "Saved", next_step: "افتح https://" } };
    assert.deepEqual(arabicFaults(planted), ["a.message", "a.next_step"]);
  });

  it("holds the Arabic checks of the message catalogues for the Arabic file", () => {
    assert.ok(Object.keys(ar).length > 0, "the Arabic file holds texts");
    assert.deepEqual(arabicFaults(ar), []);
  });
});
