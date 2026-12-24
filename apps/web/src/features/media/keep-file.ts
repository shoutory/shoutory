import { z } from "zod";
import { request } from "../../http/client";

/** Marks an uploaded file as one the library keeps. */
export const keepFile = (ws: string, id: string) =>
  request(z.unknown(), `/api/v1/workspaces/${ws}/media/${id}`, {
    method: "PATCH",
    body: { in_library: true },
  });
