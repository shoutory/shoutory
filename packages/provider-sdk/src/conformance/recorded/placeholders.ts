import { forms, MIN_SWEEP_LENGTH, REDACTED, sweeper } from "./scrubber.js";

// A provider that returns an identifier under another name is added here, with a test row.
export const IDENTIFIER_FIELDS: readonly string[] = [
  "id",
  "uri",
  "cid",
  "did",
  "handle",
  "rkey",
  "chat_id",
  "message_id",
  "message_thread_id",
  "channel_id",
  "guild_id",
  "webhook_id",
  "account_id",
  "in_reply_to_id",
  "username",
  "domain",
  "acct",
  "first_name",
  "last_name",
  "title",
  "display_name",
  "displayName",
  "note",
  "avatar",
  "header",
  // Telegram: a file, a thumbnail, an album, a chat's picture, and what leads into a chat.
  "file_id",
  "file_unique_id",
  "small_file_id",
  "small_file_unique_id",
  "big_file_id",
  "big_file_unique_id",
  "media_group_id",
  "linked_chat_id",
  "invite_link",
];

export interface PlaceholderMap {
  /** A value from a credential file or argument. */
  add(value: string): void;
  /** Adds the value of every identifier field found anywhere in a parsed answer. */
  learn(value: unknown): void;
  /** Replaces identifier fields of a JSON text by name, then every mapped value in any form. */
  redact(text: string): string;
  /** Replaces every mapped value in any form, whatever holds it. */
  sweep(text: string): string;
  /** Throws, without naming the value, when the text still holds a mapped value in any encoding. */
  refuseIfHolding(text: string): void;
}

const LOWER_CASE_FIELDS = new Set(IDENTIFIER_FIELDS.map((field) => field.toLowerCase()));
const isIdentifierField = (name: string) => LOWER_CASE_FIELDS.has(name.toLowerCase());

// A number stays a number, so the comparer still sees the same type.
function redactFields(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactFields);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([name, member]) => {
      if (!isIdentifierField(name)) return [name, redactFields(member)];
      if (typeof member === "number") return [name, 0];
      return [name, typeof member === "string" ? REDACTED : redactFields(member)];
    }),
  );
}

function valuesOf(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(valuesOf);
  if (typeof value !== "object" || value === null) return [];
  return Object.entries(value).flatMap(([name, member]) =>
    isIdentifierField(name) && (typeof member === "string" || typeof member === "number")
      ? [String(member)]
      : valuesOf(member),
  );
}

// The sweep covers the usual encodings; the refusal also checks the ones an answer is unlikely to echo.
const refusalForms = (value: string) => [
  ...forms(value),
  Buffer.from(value).toString("hex").toUpperCase(),
  encodeURIComponent(encodeURIComponent(value)),
];

function parseObject(text: string): unknown {
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === "object" && parsed !== null ? parsed : undefined;
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

export function createPlaceholderMap(): PlaceholderMap {
  const values = new Set<string>();
  const add = (value: string) => {
    if (value.length >= MIN_SWEEP_LENGTH) values.add(value);
  };
  return {
    add,
    learn(value) {
      for (const found of valuesOf(value)) add(found);
    },
    redact(text) {
      const parsed = parseObject(text);
      const structural = parsed === undefined ? text : JSON.stringify(redactFields(parsed));
      return sweeper([...values])(structural);
    },
    sweep: (text) => sweeper([...values])(text),
    refuseIfHolding(text) {
      for (const value of values) {
        if (refusalForms(value).some((form) => text.includes(form)))
          throw new Error("the recording still holds a mapped value; nothing was written");
      }
    },
  };
}
