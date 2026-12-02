// A variable is a saved value written into a post as `{{name}}`. The composer keeps the token while a post is a draft and
// writes the value in when the post is scheduled; the server refuses any token still left. There is no escape for a
// literal `{{name}}`.

const NAME = "[a-z][a-z0-9_]{0,31}";
// The mention token `{{mention:handle}}` never matches: its colon is not part of a name.
export const VARIABLE_NAME = new RegExp(`^${NAME}$`);
const TOKEN = new RegExp(`\\{\\{\\s*(${NAME})\\s*\\}\\}`, "g");

/** The names of the tokens in `text`, each once, in the order they first appear. */
export function unresolvedVariables(text: string): string[] {
  const names = new Set<string>();
  for (const found of text.matchAll(TOKEN)) names.add(found[1] as string);
  return [...names];
}

/** `text` with every token whose name has a value replaced by it; a token with no value is left as it is. */
export function resolveVariables(text: string, values: Readonly<Record<string, string>>): string {
  return text.replace(TOKEN, (token, name: string) =>
    Object.hasOwn(values, name) ? (values[name] as string) : token,
  );
}
