import { z } from "zod";

// The saved text of a workspace as the server lists it. A list holds a preview of each body; the full body is read by its
// own address when it is inserted or changed. A variable is listed whole, because the composer writes its value in.
const snippetRow = z.object({
  id: z.string(),
  kind: z.enum(["snippet", "signature", "variable"]),
  name: z.string(),
  body_preview: z.string(),
  version: z.number(),
});
export type SnippetRow = z.infer<typeof snippetRow>;

export const snippetFull = z.object({ id: z.string(), body: z.string() });

const groupRow = z.object({
  id: z.string(),
  name: z.string(),
  tags: z.array(z.string()),
  version: z.number(),
});
export type GroupRow = z.infer<typeof groupRow>;

const templateRow = z.object({
  id: z.string(),
  name: z.string(),
  version: z.number(),
  variant_count: z.number(),
  text_preview: z.string(),
});
export type TemplateRow = z.infer<typeof templateRow>;

export const mentionRow = z.object({
  provider_user_id: z.string(),
  handle: z.string(),
  display_name: z.string(),
});
export type MentionRow = z.infer<typeof mentionRow>;

/** What a template apply or an idea convert answers: the draft it made and the channels it left out. */
export const madeDraft = z.object({
  id: z.string(),
  version_id: z.string(),
  dropped: z.array(z.string()),
});

export const savedAnswer = z.object({ id: z.string() });
export const deletedAnswer = z.object({ id: z.string() });

export const snippetList = z.array(snippetRow);
export const groupList = z.array(groupRow);
export const templateList = z.array(templateRow);

export const helperBase = (workspace: string) => `/api/v1/workspaces/${workspace}`;

/** The values of the workspace's variables, by name, for the composer to write into the text. */
export function valuesOf(rows: readonly SnippetRow[]): Record<string, string> {
  return Object.fromEntries(
    rows.filter((row) => row.kind === "variable").map((row) => [row.name, row.body_preview]),
  );
}

/** The hashtags of a group as they are written into a post. */
export const tagsLine = (tags: readonly string[]): string => tags.map((tag) => `#${tag}`).join(" ");

/** A variable's token as it is written into a post. */
export const variableToken = (name: string): string => `{{${name}}}`;

/** A mention's token as it is written into a post. */
export const mentionToken = (handle: string): string => `{{mention:${handle}}}`;
