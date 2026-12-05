import { z } from "zod";

// Post text and comments reach the client page as tokens, never as markup: a token is plain text or a link to an http or
// https address, so the page renders each one without parsing anything.

export const LINK_REL = "noopener noreferrer nofollow";
const HREF_MAX = 2048;
// The address ends at the first character that could end an attribute or a tag; trailing punctuation belongs to the text.
const ADDRESS = /https?:\/\/[^\s"'<>]+/gi;
const TRAILING = /[.,;:!?)\]}]+$/;

const textToken = z.strictObject({ kind: z.literal("text"), text: z.string() });
const linkToken = z.strictObject({ kind: z.literal("link"), href: z.string(), text: z.string() });
export const token = z.discriminatedUnion("kind", [textToken, linkToken]);
export type Token = z.infer<typeof token>;

function linkable(address: string): boolean {
  if (address.length > HREF_MAX || !URL.canParse(address)) return false;
  const parsed = new URL(address);
  return (parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.hostname !== "";
}

function pushText(tokens: Token[], text: string): void {
  if (text === "") return;
  const last = tokens[tokens.length - 1];
  if (last?.kind === "text") last.text += text;
  else tokens.push({ kind: "text", text });
}

/** The tokens of a text; their texts joined give the text back. */
export function tokenize(input: string): Token[] {
  const tokens: Token[] = [];
  let at = 0;
  for (const found of input.matchAll(ADDRESS)) {
    const trailing = found[0].match(TRAILING)?.[0] ?? "";
    const address = found[0].slice(0, found[0].length - trailing.length);
    if (!linkable(address)) continue;
    pushText(tokens, input.slice(at, found.index));
    tokens.push({ kind: "link", href: address, text: address });
    at = found.index + address.length;
  }
  pushText(tokens, input.slice(at));
  return tokens;
}
