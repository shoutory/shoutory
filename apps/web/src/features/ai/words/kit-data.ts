import { z } from "zod";

export const kitSchema = z.object({
  banned_words: z.array(z.string()),
  version: z.number().int(),
});
export type Kit = z.infer<typeof kitSchema>;

export const kitPath = (workspace: string) => `/api/v1/workspaces/${workspace}/brand-kit`;
