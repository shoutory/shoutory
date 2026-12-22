import { isDeepStrictEqual } from "node:util";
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

// Node has these and the compiler's libraries do not declare them yet.
declare global {
  interface JSON {
    rawJSON(text: string): object;
    isRawJSON(value: unknown): boolean;
    parse(
      text: string,
      reviver: (key: string, value: unknown, context: { source: string }) => unknown,
    ): unknown;
  }
}

/** An object of keys and values; a number kept as its own text is not one. */
export const isTable = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value) && !JSON.isRawJSON(value);

const notOurJson = () =>
  new CliError(EXIT.other, "the file is not the JSON this client writes, so it was left as it is");

// Read as a JavaScript number, a long id or a 1.0 would come back as another one.
const asWritten = (_key: string, value: unknown, { source }: { source: string }): unknown =>
  typeof value === "number" ? JSON.rawJSON(source) : value;

function parsedJson(text: string): Record<string, unknown> {
  try {
    const value = JSON.parse(text, asWritten);
    if (isTable(value)) return value;
    throw notOurJson();
  } catch (error) {
    // The parser's message quotes the file, which may hold the client's secrets.
    if (error instanceof SyntaxError) throw notOurJson();
    throw error;
  }
}

/** The file with our entry set or removed, or nothing when it is as wanted already. */
export function editJson(text: string | undefined, change: Change): string | undefined {
  const document = text === undefined || text.trim() === "" ? {} : parsedJson(text);
  const servers = document.mcpServers ?? {};
  if (!isTable(servers)) throw notOurJson();
  if (!needed(servers[ENTRY], change)) return undefined;
  if (change.entry === undefined) delete servers[ENTRY];
  else servers[ENTRY] = change.entry;
  return `${JSON.stringify({ ...document, mcpServers: servers }, null, 2)}\n`;
}
