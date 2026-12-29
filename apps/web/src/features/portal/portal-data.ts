import { portalComment, portalListItem, type portalRequest } from "@shoutory/core/portal/view-model";
import { useCallback, useEffect, useRef, useState } from "react";
import { z } from "zod";
import type { Loaded } from "../../account/use-load";
import { ApiError, request, requestPages } from "../../http/client";
import { formatDate } from "../../i18n/i18n";
import { useFormatPrefs } from "../../ui/localized";

// What the client pages read and send. The server answers each of these from an allow-list, so the schemas here are
// the whole of what a page can show.
export const commentPage = z.object({
  data: z.array(portalComment),
  meta: z.object({ next_cursor: z.string().nullable() }),
});
export type CommentPage = z.infer<typeof commentPage>;

export type RequestView = z.infer<typeof portalRequest>;
export type Variant = RequestView["variants"][number];
export type Comment = z.infer<typeof portalComment>;
export type ListItem = z.infer<typeof portalListItem>;

const TIME = { hour: "numeric", minute: "2-digit", timeZoneName: "short" } as const;

/** Dates as the client reads them: in the zone of their device, and a time always names its zone. */
export function useDates() {
  const prefs = useFormatPrefs();
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const show = (iso: string, options: Intl.DateTimeFormatOptions) =>
    formatDate(new Date(iso), prefs, zone, options);
  return {
    day: (iso: string) => show(iso, { dateStyle: "full" }),
    time: (iso: string) => show(iso, TIME),
    both: (iso: string) => show(iso, { year: "numeric", month: "short", day: "numeric", ...TIME }),
    /** A moment in the zone of the post, which the sentence names. */
    inZone: (iso: string, timeZone: string) => ({
      date: formatDate(new Date(iso), prefs, timeZone, { dateStyle: "long" }),
      time: formatDate(new Date(iso), prefs, timeZone, { hour: "numeric", minute: "2-digit" }),
    }),
  };
}

/** How many days the server keeps the address of a decision. */
export const IP_KEPT_DAYS = 30;

export const thumbPath = (media: string) => `/api/portal/media/${media}/thumb`;
export const videoPath = (media: string) => `/api/portal/media/${media}/stripped`;
export const requestPath = (id: string) => `/api/portal/review/${id}`;

const LISTS = { waiting: "", decided: "?decided=true", unsent: "?unsent=true" };

export const readList = (group: keyof typeof LISTS): Promise<ListItem[]> =>
  requestPages(z.array(portalListItem), `/api/portal/review${LISTS[group]}`);

/** One page of a request's comments: the first when there is no cursor. */
export const readComments = (requestId: string, cursor: string | null): Promise<CommentPage> =>
  request(
    commentPage,
    `${requestPath(requestId)}/comments${cursor === null ? "" : `?cursor=${encodeURIComponent(cursor)}`}`,
    { envelope: false },
  );

export const readOne = <T>(schema: z.ZodType<T>, path: string): Promise<T> => request(schema, path);

/** Reads once and again on `reload` or `refresh`; an ended session is a failure the page shows, never a sign-in. */
export function usePortalLoad<T>(read: () => Promise<T>, key: string) {
  const [state, setState] = useState<Loaded<T>>({ status: "loading" });
  const [version, setVersion] = useState(0);
  const reader = useRef(read);
  reader.current = read;
  useEffect(() => {
    let current = true;
    void version;
    void key;
    reader.current().then(
      (data) => current && setState({ status: "done", data }),
      (error: unknown) => {
        if (!(error instanceof ApiError)) throw error;
        if (current) setState({ status: "failed", error });
      },
    );
    return () => {
      current = false;
    };
  }, [key, version]);
  return {
    state,
    refresh: useCallback(() => setVersion((now) => now + 1), []),
    reload: useCallback(() => {
      setState({ status: "loading" });
      setVersion((now) => now + 1);
    }, []),
  };
}
