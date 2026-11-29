import type { Page } from "@playwright/test";
import type { Screen } from "./screens";

const STATE_KINDS = ["error", "empty", "denied", "offline"] as const;
export type StateKind = (typeof STATE_KINDS)[number];

// A signed-out screen reads no workspace data, so only the offline state changes what it shows.
export const statesOf = (screen: Screen): readonly StateKind[] =>
  screen.audience === "founder" ? STATE_KINDS : ["offline"];

// What the shell needs to draw itself at all: the person's organizations and workspaces. Every other read of the
// screen is the one the state is about.
const SHELL = /^\/api\/v1\/(organizations|workspaces)(\/[0-9a-f-]{36})?$/;

const ANSWERS: Record<"error" | "empty" | "denied", { status: number; body: unknown }> = {
  error: { status: 500, body: { error: { code: "internal_error", message: "refused", requestId: "e2e" } } },
  empty: { status: 200, body: { data: [], meta: { next_cursor: null, actions: [] } } },
  denied: { status: 403, body: { error: { code: "forbidden", message: "refused", requestId: "e2e" } } },
};

/**
 * Puts the screen in a state and reloads it. The screen's own fixed answers were registered first, so the catch-all
 * registered now is tried before them: every read except the shell's gets the state's answer, and writes pass on.
 */
export async function intoState(page: Page, kind: StateKind): Promise<void> {
  if (kind === "offline") {
    await page.context().setOffline(true);
    // The page learns of it by the event the browser fires on a change of connection.
    await page.evaluate(() => window.dispatchEvent(new Event("offline")));
    return;
  }
  const answer = ANSWERS[kind];
  await page.route(
    (url) => url.pathname.startsWith("/api/v1/") && !SHELL.test(url.pathname),
    (route) =>
      route.request().method() === "GET"
        ? route.fulfill({
            status: answer.status,
            contentType: "application/json",
            body: JSON.stringify(answer.body),
          })
        : route.fallback(),
  );
  await page.reload();
}
