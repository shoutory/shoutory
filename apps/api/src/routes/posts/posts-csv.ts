import { POST_STATUSES } from "@shoutory/core/board";
import { z } from "zod";
import { attachmentNamed } from "../../http/content-disposition.js";
import { type App, defineRoute } from "../../http/define-route.js";
import { boundSearch, searchText } from "../../http/input.js";
import { postsFile } from "../../posts/export-file.js";
import { EXPORT_LANGUAGES } from "../../posts/export-words.js";
import { idList } from "./posts.js";

// The posts list's filter in force as a CSV file in the import's own columns.
const params = z.strictObject({ workspace_id: z.uuid().transform((id) => id.toLowerCase()) });
const query = z.strictObject({
  status: z.enum(POST_STATUSES).optional(),
  labels: idList,
  campaigns: idList,
  q: searchText().optional(),
  language: z.enum(EXPORT_LANGUAGES).default("en"),
});

// Encoded one line at a time, and each line let go of once it is on its way.
function streamOf(lines: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    pull(controller) {
      const line = lines.shift();
      if (line === undefined) controller.close();
      else controller.enqueue(encoder.encode(line));
    },
  });
}

export function registerPostsCsv(app: App): void {
  defineRoute(app, {
    method: "get",
    path: "/api/v1/workspaces/{workspace_id}/posts-csv",
    policy: "session",
    access: { workspace: "workspace_id", permission: "posts.view" },
    params,
    query,
    handler: async ({ tx, scope, query: filter }) => {
      await boundSearch(tx, filter.q);
      const statuses = filter.status === undefined ? undefined : [filter.status];
      const lines = await postsFile(tx, scope.workspaceId, { ...filter, statuses }, filter.language);
      return new Response(streamOf(lines), {
        status: 200,
        headers: {
          "content-type": "text/csv; charset=utf-8",
          "content-disposition": attachmentNamed("shoutory-posts.csv"),
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        },
      });
    },
  });
}
