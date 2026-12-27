import { createContext } from "react";
import { z } from "zod";
import { request } from "../../http/client";

// The limits the server enforces, repeated so a file that cannot be accepted is not sent at all.
export const MAX_FILE_BYTES = 2 * 1024 * 1024;
export const IMPORT_TIMEOUT_MS = 60_000;
export const LINK = "min-h-6 pointer-coarse:min-h-11 inline-flex items-center text-link underline";

export const startedSchema = z.object({ state: z.string() });
export const stagedSchema = z.object({ id: z.string(), state: z.string(), total: z.number() });

const validatedSchema = z.object({
  id: z.string(),
  state: z.string(),
  total: z.number(),
  valid: z.number(),
  /** The valid rows that can also be scheduled: the others have no slot and only import as drafts. */
  schedulable: z.number(),
  invalid: z.number(),
});
export const cancelledSchema = z.object({ kept_media: z.number() });
export type Validated = z.infer<typeof validatedSchema>;

export const committedSchema = z.object({
  id: z.string(),
  state: z.string(),
  imported: z.number().default(0),
  /** Of the posts made to be scheduled, those that are; the ones that wait for an approval are counted apart. */
  scheduled: z.number().optional(),
  waiting: z.number().default(0),
  failed: z.number().default(0),
  mode: z.string().nullable().default(null),
});
export type Committed = z.infer<typeof committedSchema>;

const issueSchema = z.object({
  reason: z.string(),
  column: z.string(),
  form: z.string().optional(),
  channel_id: z.string().optional(),
  limit: z.number().optional(),
  allowed: z.array(z.string()).optional(),
});
export type ImportIssue = z.infer<typeof issueSchema>;

/** The names of the workspace's channels by id, for the sentences that name one. */
export const ChannelNames = createContext<ReadonlyMap<string, string>>(new Map());
const rowSchema = z.object({
  row_no: z.number(),
  raw: z
    .object({
      local_date: z.string(),
      local_time: z.string(),
      text: z.string(),
      media_ids: z.string().default(""),
    })
    .loose(),
  errors: z.array(issueSchema),
  valid: z.boolean(),
  post_id: z.string().nullable(),
  commit_error: z.string().nullable(),
  version: z.number().default(1),
  slot_at: z.string().nullable().default(null),
  slot_reason: z.string().nullable().default(null),
  /** The number of an earlier row with the same channels, time and text. */
  repeats_row: z.number().nullable().default(null),
});
export type ImportRow = z.infer<typeof rowSchema>;

export const editedSchema = z.object({
  row_no: z.number(),
  version: z.number(),
  errors: z.array(issueSchema),
  valid: z.boolean(),
  slot_at: z.string().nullable().default(null),
  slot_reason: z.string().nullable().default(null),
});
export type Edited = z.infer<typeof editedSchema>;

/** How the posts are made: at their times (a row with none takes its proposed slot) or as drafts with no time. */
export type Mode = "schedule" | "drafts";

const POLL_MS = 2000;
/** A job that has not left `fetching` or `committing` after this long is reported as stuck; the server's own deadline is 2 hours. */
const POLL_LIMIT_MS = 2 * 60 * 60 * 1000 + 5 * 60 * 1000;

export const rowsPageSchema = z.object({ items: z.array(rowSchema), next_cursor: z.number().nullable() });

const FORBIDDEN_IN_NAME = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;
const MAX_NAME = 200;

/** The name sent with the file: the server keeps only a plain name of 1 to 200 characters. */
export const fileNameOf = (name: string): string =>
  name.replaceAll(FORBIDDEN_IN_NAME, "").trim().slice(0, MAX_NAME) || "import.csv";

/** The state of the wizard: what is on screen, and the answer of the server that put it there. */
export type Stage =
  | { step: "upload"; kept?: number }
  | { step: "review"; job: Validated }
  | { step: "done"; job: Validated; result: Committed };

export const jobSchema = validatedSchema.extend({
  imported: z.number(),
  scheduled: z.number().optional(),
  waiting: z.number().default(0),
  failed: z.number(),
  fetched: z.number().default(0),
  mode: z.string().nullable().default(null),
});

/** Where an earlier job goes on from; a job not yet checked has no stage and is validated first. */
export function stageOfJob(job: z.infer<typeof jobSchema>): Stage | null {
  const { imported, scheduled, waiting, failed, fetched, mode, ...checked } = job;
  if (job.state === "staged") return null;
  if (job.state === "done") {
    const result = { id: job.id, state: job.state, imported, scheduled, waiting, failed, mode };
    return { step: "done", job: checked, result };
  }
  return { step: "review", job: checked };
}

/** The states a person waits through; the page asks the job again until it has left them. */
const WORKING = new Set(["fetching", "committing"]);
export type Job = z.infer<typeof jobSchema>;

/**
 * Asks the job until it has left `fetching` or `committing` or the deadline of the server; the answer is null once the
 * page was left or the person cancelled the job.
 */
export async function settledJob(
  base: string,
  id: string,
  { onSeen, alive }: { onSeen: (job: Job) => void; alive: () => boolean },
): Promise<Job | null> {
  const until = Date.now() + POLL_LIMIT_MS;
  while (alive()) {
    const job = await request(jobSchema, `${base}/${id}`);
    if (!alive()) return null;
    onSeen(job);
    if (!WORKING.has(job.state) || Date.now() > until) return job;
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
  return null;
}
