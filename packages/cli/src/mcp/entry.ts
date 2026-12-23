import { isDeepStrictEqual } from "node:util";
import {
  applyEdits,
  createScanner,
  type FormattingOptions,
  getNodeValue,
  modify,
  type Node,
  type ParseError,
  parseTree,
} from "jsonc-parser";
import { CliError, EXIT } from "../errors.js";

export const ENTRY = "shoutory";

export interface Change {
  /** Undefined removes the entry. */
  readonly entry: Readonly<Record<string, string>> | undefined;
  readonly force: boolean;
}

/** Whether the file needs writing, given the entry it holds now; an entry that differs is the person's. */
export function needed(existing: unknown, { entry, force }: Change): boolean {
  if (entry === undefined) return existing !== undefined;
  if (existing === undefined) return true;
  if (isDeepStrictEqual(structuredClone(existing), entry)) return false;
  if (force) return true;
  throw new CliError(
    EXIT.invalid,
    `an entry named ${ENTRY} is there already and differs; add --force to replace it`,
  );
}

const notOurJson = () =>
  new CliError(EXIT.other, "the file is not the JSON this client writes, so it was left as it is");

// The parser reads past mistakes, so any it reports means the file is not understood.
function rootOf(text: string): Node {
  const errors: ParseError[] = [];
  const root = parseTree(text, errors, { allowTrailingComma: true });
  if (errors.length > 0 || root?.type !== "object") throw notOurJson();
  return root;
}

/** The value under a key. A key written twice is refused: an edit would reach one and the client read the other. */
function under(object: Node, key: string): Node | undefined {
  const found = (object.children ?? []).filter((property) => property.children?.[0]?.value === key);
  if (found.length > 1) throw notOurJson();
  return found[0]?.children?.[1];
}

/** New lines are written the way the file's own are. */
function styleOf(text: string): FormattingOptions {
  const indent = /^[ \t]+(?=["{}[\]])/m.exec(text)?.[0] ?? "  ";
  const insertSpaces = !indent.startsWith("\t");
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  return { insertSpaces, tabSize: insertSpaces ? indent.length : 2, eol };
}

/** Where the comma that follows `from` stands, past blanks and comments. */
function commaAfter(text: string, from: number): number | undefined {
  const scanner = createScanner(text, true);
  scanner.setPosition(from);
  scanner.scan();
  const token = text.slice(scanner.getTokenOffset(), scanner.getTokenOffset() + scanner.getTokenLength());
  return token === "," ? scanner.getTokenOffset() : undefined;
}

const BLANK = /^[ \t\r]*$/;

/** The text without this stretch; a line it leaves empty goes too. */
function cut(text: string, from: number, to: number): string {
  const lineStart = text.lastIndexOf("\n", from - 1) + 1;
  const found = text.indexOf("\n", to);
  const lineEnd = found === -1 ? text.length : found;
  const opens = BLANK.test(text.slice(lineStart, from));
  if (opens && BLANK.test(text.slice(to, lineEnd))) return text.slice(0, lineStart) + text.slice(lineEnd + 1);
  if (opens) return text.slice(0, from) + text.slice(to).replace(/^[ \t]+/, "");
  return text.slice(0, from).replace(/[ \t]+$/, "") + text.slice(to);
}

/**
 * The text without one property of an object and the one comma that separates it: the one that follows it, or for a
 * last property the one before. Comments stay where they are.
 */
function without(text: string, table: Node, key: string): string {
  const properties = table.children ?? [];
  const index = properties.findIndex((property) => property.children?.[0]?.value === key);
  const ours = properties[index] as Node;
  const end = ours.offset + ours.length;
  const after = commaAfter(text, end);
  if (after !== undefined) {
    if (BLANK.test(text.slice(end, after))) return cut(text, ours.offset, after + 1);
    return cut(text.slice(0, after) + text.slice(after + 1), ours.offset, end);
  }
  const rest = cut(text, ours.offset, end);
  const previous = properties[index - 1];
  const before = previous && commaAfter(text, previous.offset + previous.length);
  return before === undefined ? rest : rest.slice(0, before) + rest.slice(before + 1);
}

// The parser's objects have no prototype, and an emptied server list reads the same as none.
function comparable(document: Record<string, unknown>, root: string): Record<string, unknown> {
  const { [root]: servers, ...rest } = document;
  const empty = typeof servers === "object" && servers !== null && Object.keys(servers).length === 0;
  return empty || servers === null ? rest : document;
}

const documentOf = (text: string) => structuredClone(getNodeValue(rootOf(text))) as Record<string, unknown>;

/** Reads the new text back: every value but our entry must be what it was. */
function checked(text: string, next: string, { entry }: Change, root: string): string {
  const wanted = documentOf(text);
  const servers = { ...(wanted[root] as object | null | undefined) } as Record<string, unknown>;
  if (entry === undefined) delete servers[ENTRY];
  else servers[ENTRY] = entry;
  const expected = comparable({ ...wanted, [root]: servers }, root);
  if (isDeepStrictEqual(comparable(documentOf(next), root), expected)) return next;
  throw new CliError(EXIT.other, "the file cannot be edited safely; change the entry in it by hand");
}

/** The file with our entry under `root` set or removed, or nothing when it is as wanted already. */
export function editJson(text: string | undefined, change: Change, root: string): string | undefined {
  const { entry } = change;
  if (text === undefined || text.trim() === "") {
    if (entry === undefined) return undefined;
    return `${JSON.stringify({ [root]: { [ENTRY]: entry } }, null, 2)}\n`;
  }
  const servers = under(rootOf(text), root);
  const table = servers?.type === "object" ? servers : undefined;
  if (servers !== undefined && table === undefined && servers.type !== "null") throw notOurJson();
  const existing = table === undefined ? undefined : under(table, ENTRY);
  if (!needed(existing === undefined ? undefined : getNodeValue(existing), change)) return undefined;
  if (entry === undefined) return checked(text, without(text, table as Node, ENTRY), change, root);
  const path = servers?.type === "null" ? [root] : [root, ENTRY];
  const value = servers?.type === "null" ? { [ENTRY]: entry } : entry;
  const next = applyEdits(text, modify(text, path, value, { formattingOptions: styleOf(text) }));
  return checked(text, next, change, root);
}
