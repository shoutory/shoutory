import { BOARD_COLUMNS, type BoardColumn } from "@shoutory/core/board";
import { z } from "zod";
import { request } from "../../http/client";
import { chipSchema } from "../labels/label-data";

const targetSchema = z.object({
  variant_id: z.string(),
  schedule_state: z.string(),
  due_at: z.string().nullable(),
  due_tz: z.string().nullable(),
});

const approvalSchema = z.object({
  request_id: z.string(),
  kind: z.enum(["publish", "edit", "delete", "budget"]),
  step: z.number().int(),
  step_count: z.number().int(),
  stale: z.boolean(),
  can_withdraw: z.boolean(),
});
export type Approval = z.infer<typeof approvalSchema>;

// What the screen reads of a card: the server decides the moves, so the screen never works one out.
const cardSchema = z.object({
  id: z.string(),
  status: z.string(),
  excerpt: z.string().nullable(),
  labels: z.array(chipSchema).default([]),
  target_count: z.number().int(),
  targets: z.array(targetSchema),
  approval_covers: z.boolean(),
  moves: z.array(z.object({ column: z.enum(BOARD_COLUMNS), variant_ids: z.array(z.string()) })),
  move_reason: z.string().nullable(),
  approval: approvalSchema.optional(),
});
export type Card = z.infer<typeof cardSchema>;

export const pageSchema = z.object({
  data: z.array(cardSchema),
  meta: z.object({ next_cursor: z.string().nullable(), approval_policy: z.boolean() }),
});
export type ColumnPage = z.infer<typeof pageSchema>;

// Opening a menu lays the whole board out again, so its delay on a slow phone grows with the cards shown.
const PAGE_SIZE = 20;

export function readColumn(ws: string, column: BoardColumn, cursor: string | null): Promise<ColumnPage> {
  const query = new URLSearchParams({ column, limit: String(PAGE_SIZE) });
  if (cursor !== null) query.set("cursor", cursor);
  return request(pageSchema, `/api/v1/workspaces/${ws}/board?${query}`, { envelope: false });
}
