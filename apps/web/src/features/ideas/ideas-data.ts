import { z } from "zod";

// An idea as the server lists it: a preview of the body, whether a draft was made from it, and the version a change is made
// against. The full body is read by its own address when the idea is changed.
const ideaRow = z.object({
  id: z.string(),
  title: z.string(),
  body_preview: z.string(),
  status: z.enum(["open", "converted"]),
  version: z.number(),
});
export type Idea = z.infer<typeof ideaRow>;
export const ideaList = z.array(ideaRow);

export const ideaFull = z.object({
  id: z.string(),
  title: z.string(),
  body: z.string(),
  version: z.number(),
});

export const savedIdea = z.object({ id: z.string() });

export const TITLE_MAX = 120;
export const BODY_MAX = 5000;
