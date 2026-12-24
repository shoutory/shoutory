import { vi } from "vitest";
import { type Api, json, stubApi } from "./app";

type TodayAnswer = (list: string) => Response | Promise<Response>;

const NOTHING: TodayAnswer = () => json({ data: { items: [] } });

/** The shared stub, with the post lists of the workspace home, which it does not know. */
export function stubHome(api: Api = {}, today: TodayAnswer = NOTHING) {
  const shared = stubApi(api);
  const stub = vi.fn((path: string, init?: RequestInit) => {
    const url = new URL(path, "http://same-origin.invalid");
    if (url.pathname.endsWith("/today/posts")) {
      return Promise.resolve(today(url.searchParams.get("list") ?? ""));
    }
    if (url.pathname.endsWith("/posts")) {
      return Promise.resolve(json({ data: [], meta: { next_cursor: null } }));
    }
    return shared(path, init);
  });
  vi.stubGlobal("fetch", stub);
  return stub;
}
