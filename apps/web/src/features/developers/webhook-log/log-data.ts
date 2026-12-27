import { useCallback, useRef, useState } from "react";
import { z } from "zod";
import { useLoad } from "../../../account/use-load";
import { ApiError, request } from "../../../http/client";
import { endpointPath, endpointSchema } from "../webhooks/webhooks-data";

const deliverySchema = z.object({
  id: z.string(),
  event_id: z.string(),
  event_type: z.string(),
  sequence: z.number(),
  attempt: z.number(),
  status: z.enum(["pending", "delivered", "failed", "cancelled"]),
  class: z.string().nullable(),
  response_status: z.number().nullable(),
  excerpt: z.string(),
  attempted_at: z.string().nullable(),
  next_attempt_at: z.string().nullable(),
  duration_ms: z.number().nullable(),
});
export type Delivery = z.infer<typeof deliverySchema>;

export const pageSchema = z.object({
  data: z.array(deliverySchema),
  meta: z.object({ next_cursor: z.string().nullable() }),
});

const viewSchema = z.object({ endpoint: endpointSchema, page: pageSchema });
type View = z.infer<typeof viewSchema>;

export const deliveriesPath = (workspace: string, endpoint: string) =>
  `${endpointPath(workspace, endpoint)}/deliveries`;

const readPage = (path: string, cursor: string | null) =>
  request(pageSchema, cursor === null ? path : `${path}?cursor=${encodeURIComponent(cursor)}`, {
    envelope: false,
  });

/**
 * The endpoint and the attempts read so far. A read after a change reads as many pages as are on screen, so a row the
 * person scrolled to stays there.
 */
export function useDeliveryLog(workspace: string, endpoint: string) {
  const wanted = useRef(1);
  const [more, setMore] = useState<"idle" | "busy" | ApiError>("idle");
  const read = useCallback(
    async (_schema: z.ZodType<View>, path: string): Promise<View> => {
      const list = deliveriesPath(workspace, endpoint);
      const [target, first] = await Promise.all([request(endpointSchema, path), readPage(list, null)]);
      let page = first;
      for (let n = 1; n < wanted.current && page.meta.next_cursor !== null; n++) {
        const next = await readPage(list, page.meta.next_cursor);
        page = { data: [...page.data, ...next.data], meta: next.meta };
      }
      return { endpoint: target, page };
    },
    [workspace, endpoint],
  );
  const loaded = useLoad(viewSchema, endpointPath(workspace, endpoint), 0, read);
  const showMore = async () => {
    const { state } = loaded;
    if (state.status !== "done" || state.data.page.meta.next_cursor === null) return;
    setMore("busy");
    try {
      const next = await readPage(deliveriesPath(workspace, endpoint), state.data.page.meta.next_cursor);
      wanted.current += 1;
      loaded.replace({
        endpoint: state.data.endpoint,
        page: { data: [...state.data.page.data, ...next.data], meta: next.meta },
      });
      setMore("idle");
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      setMore(error);
    }
  };
  return { ...loaded, more, showMore };
}
