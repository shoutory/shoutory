import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { AUDIT_ACTIONS } from "@shoutory/core/audit/actions";
import { PERMISSIONS } from "@shoutory/core/authz";
import { describe, expect, it } from "vitest";

// A text tripwire: every action literal that a function writes an audit row with must be in the closed list, and every
// listed code must still be written somewhere. A migration file holds many functions, so each function body is read on
// its own, with its comments cut out; a literal that only looks like a code (a permission, a schema-qualified table, an
// outbox type) is filtered out. The admission function takes its audit action as one argument, so a code counts there
// only in that argument.
const ROOT = resolve(import.meta.dirname, "../../../..");
const SKIPPED = new Set(["node_modules", "dist", ".turbo", ".artifacts"]);
const WRITES_AUDIT = /audit_(?:insert|insert_instance|append)\(|\baudit\(ctx|\baudited\(/;
const ADMIT = "ledger_admit_target(";
const AUDIT_PARAMETER = "p_audit";
// An outbox type looks like an action code but is not one, so its insert statement is not read.
const OUTBOX_INSERT = /INSERT INTO app\.outbox[^;]*;/g;
const OUTBOX_ALIAS = /app\.outbox\s+(?:AS\s+)?([a-z_]\w*)/gi;
const DOLLAR_BODY = /\$([A-Za-z_]*)\$([\s\S]*?)\$\1\$/g;
const LITERAL = /["']([a-z]+(?:_[a-z]+)*\.[a-z]+(?:_[a-z]+)*)["']/g;
const NOT_ACTIONS = new Set<string>(PERMISSIONS);

async function walk(dir: string, found: string[]): Promise<string[]> {
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const path = join(dir, entry.name);
    if (entry.isDirectory() && !SKIPPED.has(entry.name) && entry.name !== "test") await walk(path, found);
    else if (/\.(ts|sql)$/.test(entry.name) && !/\.test\.ts$/.test(entry.name)) found.push(path);
  }
  return found;
}

// Cuts `--` comments, leaving the text of quoted literals as it is.
function stripComments(sql: string): string {
  let out = "";
  let quoted = false;
  for (let at = 0; at < sql.length; at++) {
    const ch = sql[at] ?? "";
    if (ch === "'") quoted = !quoted;
    if (!quoted && ch === "-" && sql[at + 1] === "-") {
      while (at < sql.length && sql[at] !== "\n") at++;
      out += "\n";
      continue;
    }
    out += ch;
  }
  return out;
}

// The arguments of the call whose opening bracket is at `open`, split at the top level, and where the call ends.
function callArguments(text: string, open: number): { args: string[]; end: number } {
  const args: string[] = [];
  let depth = 0;
  let current = "";
  let quoted = false;
  for (let at = open + 1; at < text.length; at++) {
    const ch = text[at] ?? "";
    if (ch === "'") quoted = !quoted;
    if (!quoted && ch === "(") depth++;
    if (!quoted && ch === ")" && depth-- === 0) return { args: [...args, current.trim()], end: at + 1 };
    if (!quoted && ch === "," && depth === 0) {
      args.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  throw new Error("a call is not closed");
}

function literalsOf(text: string): string[] {
  const found: string[] = [];
  for (const [, literal] of text.matchAll(LITERAL)) {
    if (literal && !/^(app|pgboss)\./.test(literal) && !NOT_ACTIONS.has(literal)) found.push(literal);
  }
  return found;
}

// A comparison of `<alias>.type` where the alias names app.outbox in this body is an outbox type, not an action.
function withoutOutboxTypeTests(body: string): string {
  let text = body;
  for (const [, alias] of body.matchAll(OUTBOX_ALIAS)) {
    const test = new RegExp(
      `\\b${alias}\\.type\\s*(?:<>|=)\\s*(?:ALL\\s*\\(ARRAY\\[[^\\]]*\\]\\)|'[^']*')`,
      "g",
    );
    text = text.replace(test, "");
  }
  return text;
}

// Takes every call of the admission function out of the body and gives the text of its audit argument.
function takeAdmitCalls(body: string, slot: number): { rest: string; audit: string[] } {
  let rest = "";
  const audit: string[] = [];
  let from = 0;
  for (let at = body.indexOf(ADMIT); at >= 0; at = body.indexOf(ADMIT, from)) {
    const { args, end } = callArguments(body, at + ADMIT.length - 1);
    audit.push(args[slot] ?? "");
    rest += body.slice(from, at);
    from = end;
  }
  return { rest: rest + body.slice(from), audit };
}

function codesWrittenBy(body: string, slot: number): string[] {
  const clean = withoutOutboxTypeTests(stripComments(body).replace(OUTBOX_INSERT, ""));
  const { rest, audit } = takeAdmitCalls(clean, slot);
  return [...audit.flatMap(literalsOf), ...(WRITES_AUDIT.test(rest) ? literalsOf(rest) : [])];
}

function auditSlot(sql: string): number | undefined {
  const at = sql.indexOf(`FUNCTION app.${ADMIT}`);
  if (at < 0) return undefined;
  const { args } = callArguments(sql, at + `FUNCTION app.${ADMIT}`.length - 1);
  return args.findIndex((arg) => arg.startsWith(`${AUDIT_PARAMETER} `));
}

async function literalsWritten(): Promise<Set<string>> {
  const sources = [
    ...(await walk(join(ROOT, "apps/api/src"), [])),
    ...(await walk(join(ROOT, "packages/db/migrations"), [])),
  ];
  const texts = await Promise.all(
    sources.map(async (file) => ({ file, text: await readFile(file, "utf8") })),
  );
  const slot = texts.map(({ text }) => auditSlot(text)).find((found) => found !== undefined);
  if (slot === undefined || slot < 0)
    throw new Error(`the admission function has no ${AUDIT_PARAMETER} parameter`);
  const found = new Set<string>();
  for (const { file, text } of texts) {
    const bodies = file.endsWith(".sql")
      ? [...text.matchAll(DOLLAR_BODY)].map((match) => match[2] ?? "")
      : [text];
    for (const body of bodies) for (const code of codesWrittenBy(body, slot)) found.add(code);
  }
  return found;
}

describe("audit action codes", () => {
  it("existing audit_insert and audit_append literals all appear in the closed table, and every listed code is still written", async () => {
    const written = await literalsWritten();
    const listed = new Set<string>(AUDIT_ACTIONS);
    expect([...written].filter((code) => !listed.has(code))).toEqual([]);
    expect(AUDIT_ACTIONS.filter((code) => !written.has(code))).toEqual([]);
  });
});
