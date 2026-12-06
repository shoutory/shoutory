import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { AUDIT_ACTIONS } from "@shoutory/core/audit/actions";
import { AUDIT_METADATA_KEYS } from "@shoutory/core/audit/projection";
import { describe, expect, it } from "vitest";

// A writer that adds a metadata key must say here whether a reader may see it: the key joins its action's list in
// projection.ts, or it is named below as withheld (free text, a value that may be secret). A key in neither fails.
const ROOT = resolve(import.meta.dirname, "../../../..");
const WITHHELD: Readonly<Record<string, readonly string[]>> = {
  "approval.decided": ["claimed_identity_id"],
  "approval.owner_override_used": ["actor_id", "reason"],
  "approval.undone": ["claimed_identity_id"],
  "instance.app_replaced": ["instance_host"],
  "instance.setting_set": ["value"],
  "queue.deleted": ["name"],
  "recurrence.deleted": ["name"],
};

async function routeFiles(dir: string, found: string[]): Promise<string[]> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) await routeFiles(path, found);
    else if (entry.name.endsWith(".ts")) found.push(path);
  }
  return found;
}

function stringifiedKeys(text: string): string[] {
  return [...text.matchAll(/JSON\.stringify\(\{([^}]*)\}\)/g)]
    .flatMap(([, body]) => (body ?? "").split(","))
    .map((part) => part.trim().split(":")[0]?.trim() ?? "")
    .filter((key) => /^[a-z_]+$/.test(key));
}

// Each call that writes an audit row from TypeScript, with the actions it can write: the action named in the call, or,
// when a helper passes the action in, every action the file names.
function auditCalls(text: string): { body: string; actions: string[] }[] {
  const named = (part: string) =>
    AUDIT_ACTIONS.filter((action) => part.includes(`"${action}"`) || part.includes(`'${action}'`));
  return [...text.matchAll(/audit_insert(?:_instance)?\(/g)].map((found) => {
    const start = text.lastIndexOf("query(", found.index);
    const body = text.slice(start, close(text, start + "query".length) + 1);
    const direct = named(body);
    return { body, actions: direct.length > 0 ? direct : named(text) };
  });
}

function close(text: string, open: number): number {
  let depth = 0;
  for (let at = open; at < text.length; at++) {
    if (text[at] === "(") depth++;
    else if (text[at] === ")" && --depth === 0) return at;
  }
  return text.length;
}

function topLevelParts(inner: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = "";
  for (const char of inner) {
    if (char === "(") depth++;
    if (char === ")") depth--;
    if (char === "," && depth === 0) {
      parts.push(current);
      current = "";
    } else current += char;
  }
  return [...parts, current];
}

// The keys of every `jsonb_build_object` inside the call, even keys of a nested one: a nested object is still metadata.
function sqlKeys(call: string): string[] {
  const keys: string[] = [];
  for (const found of call.matchAll(/jsonb_build_object\(/g)) {
    const open = found.index + found[0].length - 1;
    const parts = topLevelParts(call.slice(open + 1, close(call, open)));
    parts.forEach((part, index) => {
      if (index % 2 === 0) keys.push(part.trim().replace(/^'|'$/g, ""));
    });
  }
  return keys;
}

async function writtenBySql(): Promise<Map<string, Set<string>>> {
  const dir = join(ROOT, "packages/db/migrations");
  const found = new Map<string, Set<string>>();
  for (const name of (await readdir(dir)).filter((file) => file.endsWith(".sql"))) {
    const text = await readFile(join(dir, name), "utf8");
    for (const call of text.matchAll(/audit_(?:append|insert|insert_instance)\(/g)) {
      const open = call.index + call[0].length - 1;
      const body = text.slice(open, close(text, open) + 1);
      const action = /'([a-z_]+\.[a-z_]+)'/.exec(body)?.[1];
      if (action === undefined || !(AUDIT_ACTIONS as readonly string[]).includes(action)) continue;
      const keys = found.get(action) ?? new Set<string>();
      for (const key of sqlKeys(body)) keys.add(key);
      found.set(action, keys);
    }
  }
  return found;
}

const known = (action: string): Set<string> =>
  new Set([
    ...((AUDIT_METADATA_KEYS as Record<string, readonly string[]>)[action] ?? []),
    ...(WITHHELD[action] ?? []),
  ]);

describe("audit metadata allowlist", () => {
  it("lists every action, and every key a SQL writer puts in an action's metadata is listed or withheld", async () => {
    expect(AUDIT_ACTIONS.filter((action) => !Object.hasOwn(AUDIT_METADATA_KEYS, action))).toEqual([]);
    const unlisted: string[] = [];
    for (const [action, keys] of await writtenBySql()) {
      for (const key of keys) if (!known(action).has(key)) unlisted.push(`${action}.${key}`);
    }
    expect(unlisted).toEqual([]);
  });

  it("knows every key an API route writes in an audit row's metadata under that row's own action", async () => {
    const unknown: string[] = [];
    for (const file of await routeFiles(join(ROOT, "apps/api/src"), [])) {
      const text = await readFile(file, "utf8");
      for (const call of auditCalls(text)) {
        const allowed = new Set(call.actions.flatMap((action) => [...known(action)]));
        for (const key of stringifiedKeys(call.body))
          if (!allowed.has(key)) unknown.push(`${file.slice(ROOT.length)}:${call.actions.join("|")}:${key}`);
      }
    }
    expect(unknown).toEqual([]);
  });
});
