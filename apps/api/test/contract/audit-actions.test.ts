import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { AUDIT_ACTIONS } from "@shoutory/core/audit/actions";
import { PERMISSIONS } from "@shoutory/core/authz";
import { describe, expect, it } from "vitest";

// A text tripwire: every action literal in a file that writes an audit row must be in the closed list, and every listed
// code must still be written somewhere. A literal that only looks like a code (a permission, a schema-qualified table)
// is filtered out.
const ROOT = resolve(import.meta.dirname, "../../../..");
const SKIPPED = new Set(["node_modules", "dist", ".turbo", ".artifacts"]);
const WRITES_AUDIT = /audit_(?:insert|insert_instance|append)\(|\baudit\(ctx|\baudited\(/;
// An outbox type looks like an action code but is not one, so its insert statement is not read.
const OUTBOX_INSERT = /INSERT INTO app\.outbox[^;]*;/g;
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

async function literalsWritten(): Promise<Set<string>> {
  const files = [
    ...(await walk(join(ROOT, "apps/api/src"), [])),
    ...(await walk(join(ROOT, "packages/db/migrations"), [])),
  ];
  const found = new Set<string>();
  for (const file of files) {
    const text = (await readFile(file, "utf8")).replace(OUTBOX_INSERT, "");
    if (!WRITES_AUDIT.test(text)) continue;
    for (const [, literal] of text.matchAll(LITERAL)) {
      if (literal && !/^(app|pgboss)\./.test(literal) && !NOT_ACTIONS.has(literal)) found.add(literal);
    }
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
