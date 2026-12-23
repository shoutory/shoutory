import { isDeepStrictEqual } from "node:util";
import { parse, TomlError } from "smol-toml";
import { CliError, EXIT } from "../errors.js";
import { type Change, ENTRY, needed } from "./entry.js";

const isTable = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const OURS = /^\s*\[\s*mcp_servers\s*\.\s*(?:shoutory|"shoutory")\s*(?:\.[^\]]*)?\]\s*(?:#.*)?$/;
const TABLE = /^\s*\[/;

export const tomlBlock = (entry: Readonly<Record<string, string>>): string[] => [
  `[mcp_servers.${ENTRY}]`,
  ...Object.entries(entry).map(([key, value]) => `${key} = ${JSON.stringify(value)}`),
];

function parsed(text: string): Record<string, unknown> {
  try {
    return structuredClone(parse(text));
  } catch (error) {
    // The parser's message quotes the file, which may hold the client's secrets.
    if (!(error instanceof TomlError)) throw error;
    throw new CliError(EXIT.other, "the file is not valid TOML, so it was left as it is");
  }
}

/** Where our own table starts and ends, leaving the comments that introduce the next one. */
function ownLines(lines: readonly string[]): { start: number; count: number } | undefined {
  const start = lines.findIndex((line) => OURS.test(line));
  if (start === -1) return undefined;
  let end = start + 1;
  while (end < lines.length && (!TABLE.test(lines[end] ?? "") || OURS.test(lines[end] ?? ""))) end += 1;
  while (end > start + 1 && /^\s*(?:#.*)?$/.test(lines[end - 1] ?? "")) end -= 1;
  return { start, count: end - start };
}

function rewritten(text: string, change: Change): string {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text === "" ? [] : text.split(/\r?\n/);
  const own = ownLines(lines);
  if (change.entry === undefined) {
    if (own) lines.splice(own.start, own.count);
    if (own && lines[own.start - 1] === "") lines.splice(own.start - 1, 1);
    return lines.join(eol);
  }
  const block = tomlBlock(change.entry);
  if (own) {
    lines.splice(own.start, own.count, ...block);
    return lines.join(eol);
  }
  const before = text === "" || text.endsWith("\n") ? text : `${text}${eol}`;
  return `${before}${before === "" ? "" : eol}${block.join(eol)}${eol}`;
}

/** What the edited file must say: the old one, with our entry alone changed. */
function expected(document: Record<string, unknown>, entry: Change["entry"]): Record<string, unknown> {
  const servers = isTable(document.mcp_servers) ? { ...document.mcp_servers } : {};
  if (entry === undefined) delete servers[ENTRY];
  else servers[ENTRY] = entry;
  return { ...document, mcp_servers: servers };
}

const comparable = (document: Record<string, unknown>) => {
  const { mcp_servers: servers, ...rest } = document;
  return isTable(servers) && Object.keys(servers).length === 0 ? rest : document;
};

/** The file with our table set or removed, or nothing when it is as wanted already. */
export function editToml(text: string | undefined, change: Change): string | undefined {
  const document = parsed(text ?? "");
  const servers = isTable(document.mcp_servers) ? document.mcp_servers : {};
  if (!needed(servers[ENTRY], change)) return undefined;
  const next = rewritten(text ?? "", change);
  const wanted = comparable(expected(document, change.entry));
  if (!isDeepStrictEqual(comparable(parsed(next)), wanted)) {
    throw new CliError(EXIT.other, "the file cannot be edited safely; change the entry in it by hand");
  }
  return next;
}
