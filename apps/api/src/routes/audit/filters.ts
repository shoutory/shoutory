import { z } from "zod";
import { pageQuery, searchText } from "../../http/input.js";

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

/** The page and the filters the audit log of a workspace and the one of an organization both take. */
export const logQuery = pageQuery.extend({
  actor: searchText(128).optional(),
  action: z
    .string()
    .max(64)
    .regex(/^[a-z_]+(\.[a-z_]+)+$/)
    .optional(),
  resource_kind: searchText(64).optional(),
  resource_id: searchText(128).optional(),
  from: day.optional(),
  to: day.optional(),
});
