// A mention is stored as the neutral token `{{mention:handle}}` and written as the provider spells it where the version is
// frozen. The handle is the account name, with its server after an `@` where the provider has one. Anything outside this
// grammar is never rendered, so a token cannot carry text into a post.

const HANDLE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}(?:@[A-Za-z0-9.-]{1,253})?$/;
const TOKEN = /\{\{mention:([^{}\s]{1,320})\}\}/g;

/** Whether `handle` is one a mention token may carry. */
export const isMentionHandle = (handle: string): boolean => HANDLE.test(handle);

/** The provider's mention syntax: a template with `{handle}` once; absent, a mention is the plain `@handle`. */
export interface MentionSyntax {
  readonly template: string;
}

/** `text` with every valid mention token written by the syntax; a token with a handle outside the grammar is left as it is. */
export function renderMentions(text: string, syntax: MentionSyntax | undefined): string {
  const template = syntax?.template ?? "@{handle}";
  return text.replace(TOKEN, (token, handle: string) =>
    HANDLE.test(handle) ? template.replace("{handle}", () => handle) : token,
  );
}
