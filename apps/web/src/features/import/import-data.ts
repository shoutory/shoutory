import { z } from "zod";

// The limits the server enforces, repeated so a file that cannot be accepted is not sent at all.
export const MAX_FILE_BYTES = 2 * 1024 * 1024;
export const IMPORT_TIMEOUT_MS = 60_000;
export const LINK = "min-h-6 pointer-coarse:min-h-11 inline-flex items-center text-link underline";

export const stagedSchema = z.object({ id: z.string(), state: z.string(), total: z.number() });

export const validatedSchema = z.object({
  id: z.string(),
  state: z.string(),
  total: z.number(),
  valid: z.number(),
  invalid: z.number(),
});
export type Validated = z.infer<typeof validatedSchema>;

export const committedSchema = z.object({
  id: z.string(),
  state: z.string(),
  imported: z.number(),
  failed: z.number(),
});
export type Committed = z.infer<typeof committedSchema>;

const issueSchema = z.object({ reason: z.string(), column: z.string(), form: z.string().optional() });
const rowSchema = z.object({
  row_no: z.number(),
  raw: z.object({ local_date: z.string(), local_time: z.string(), text: z.string() }).loose(),
  errors: z.array(issueSchema),
  valid: z.boolean(),
  post_id: z.string().nullable(),
  commit_error: z.string().nullable(),
});
export type ImportRow = z.infer<typeof rowSchema>;

export const rowsPageSchema = z.object({ items: z.array(rowSchema), next_cursor: z.number().nullable() });

const FORBIDDEN_IN_NAME = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;
const MAX_NAME = 200;

/** The name sent with the file: the server keeps only a plain name of 1 to 200 characters. */
export const fileNameOf = (name: string): string =>
  name.replaceAll(FORBIDDEN_IN_NAME, "").trim().slice(0, MAX_NAME) || "import.csv";

/** The state of the wizard: what is on screen, and the answer of the server that put it there. */
export type Stage =
  | { step: "upload" }
  | { step: "review"; job: Validated }
  | { step: "done"; job: Validated; result: Committed };

export const jobSchema = validatedSchema.extend({ imported: z.number(), failed: z.number() });

/** Where an earlier job goes on from; a job not yet checked has no stage and is validated first. */
export function stageOfJob(job: z.infer<typeof jobSchema>): Stage | null {
  const { imported, failed, ...checked } = job;
  if (job.state === "staged") return null;
  if (job.state === "done")
    return { step: "done", job: checked, result: { id: job.id, state: job.state, imported, failed } };
  return { step: "review", job: checked };
}
