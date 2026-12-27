import { i18n, type Messages } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { createMemoryRouter, type RouteObject, RouterProvider } from "react-router";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  closeApp,
  follow,
  mountRouted,
  openApp,
  pageOf,
  routerReady,
  stubApi,
  WORKSPACES,
} from "../test/support/app";
import { routes } from "./routes";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const catalogs = import.meta.glob<{ messages: Messages }>("./messages/*.po", { eager: true });
const SESSION = {
  data: {
    session: { id: "s1", expiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString() },
    user: {
      id: "u1",
      name: "Person Sample",
      email: "person@example.test",
      emailVerified: true,
      avatarAt: null,
    },
  },
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const refusal = (code: string, status: number) =>
  json({ error: { code, message: "words the user must never see", requestId: "req-42" } }, status);

let root: Root | undefined;
let fetchStub = vi.fn();

beforeAll(() => {
  i18n.load("en", catalogs["./messages/en.po"]?.messages ?? {});
  i18n.activate("en");
});

afterEach(() => {
  closeApp();
  act(() => root?.unmount());
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function visit(path: string, answer?: () => Promise<Response>) {
  fetchStub = vi.fn(answer ?? (() => Promise.resolve(json(SESSION))));
  vi.stubGlobal("fetch", fetchStub);
  const router = createMemoryRouter(routes, { initialEntries: [path] });
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => {
    root?.render(
      <I18nProvider i18n={i18n}>
        <RouterProvider router={router} />
      </I18nProvider>,
    );
    await routerReady(router);
  });
  await follow(router, routes);
  return { router, host };
}

describe("the session guard", () => {
  // The shell loader asks for the organizations and workspaces too, so each path has its own answer (the harness).
  it("lets a signed-in visitor in: `/` opens the first workspace in the shell", async () => {
    stubApi({ workspaces: pageOf([WORKSPACES[0]]) });
    const { host, router } = await openApp("/");
    expect(router.state.location.pathname).toBe("/w/w1");
    expect(host.querySelector("main h1")?.textContent).toBe("Acme One");
  });

  it("`/` opens All clients for a person who reaches several clients of one organization", async () => {
    stubApi();
    const { router } = await openApp("/");
    expect(router.state.location.pathname).toBe("/o/o1");
  });

  it("sends a signed-out visitor to sign-in with the page they asked for", async () => {
    const { router, host } = await visit("/", () => Promise.resolve(refusal("unauthenticated", 401)));
    expect(router.state.location.pathname).toBe("/sign-in");
    expect(router.state.location.search).toBe("?return-to=%2F");
    expect(host.querySelector("h1")?.textContent).toBe("Sign in");
  });

  it.each([
    [
      "session-expired, a protocol-relative URL",
      `/session-expired?return-to=${encodeURIComponent("//evil.example.test")}`,
      "/sign-in?return-to=%2F",
    ],
    [
      "session-expired, a path on this origin",
      `/session-expired?return-to=${encodeURIComponent("/calendar")}`,
      "/sign-in?return-to=%2Fcalendar",
    ],
  ])("the link on %s follows only a path on this origin", async (_name, path, expected) => {
    const { host } = await visit(path);
    expect(host.querySelector("a")?.getAttribute("href")).toBe(expected);
    expect(fetchStub).not.toHaveBeenCalled();
  });
});

describe("system pages", () => {
  it.each([
    [
      "a 503",
      () => Promise.resolve(refusal("service_unavailable", 503)),
      "Shoutory is not reachable right now",
    ],
    [
      "a network failure",
      () => Promise.reject(new TypeError("Failed to fetch")),
      "Shoutory is not reachable right now",
    ],
    ["a 403", () => Promise.resolve(refusal("forbidden", 403)), "You do not have access to this page"],
    ["a 500", () => Promise.resolve(refusal("internal_error", 500)), "Shoutory did not start correctly"],
    [
      "an answer that is not the contract",
      () => Promise.resolve(json({ data: 1 })),
      "Shoutory did not start correctly",
    ],
    [
      "a fault of the page itself",
      () =>
        Promise.resolve(
          Object.assign(json({}), { json: () => Promise.reject(new RangeError("a fault in the page")) }),
        ),
      "This page stopped working",
    ],
  ])("%s while the guard asks shows its own page", async (_name, answer, title) => {
    const { host } = await visit("/", answer);
    expect(host.querySelector("h1")?.textContent).toBe(title);
    const shown = host.textContent ?? "";
    expect(shown).not.toMatch(/words the user must never see|api call failed|\b50[03]\b|\bat \w+ \(/);
  });

  it("the start-up failure page keeps the request id behind a disclosure", async () => {
    const { host } = await visit("/", () => Promise.resolve(refusal("internal_error", 500)));
    expect(host.querySelector("details summary")?.textContent).toBe("Details");
    expect(host.querySelector("details")?.textContent).toContain("req-42");
  });

  it("an unknown address is the not-found page and asks no one", async () => {
    const { host } = await visit("/no/such/page");
    expect(host.querySelector("h1")?.textContent).toBe("Page not found");
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it("the session-expired page has its own words", async () => {
    const { host } = await visit("/session-expired");
    expect(host.querySelector("h1")?.textContent).toBe("Your session has ended");
    expect(fetchStub).not.toHaveBeenCalled();
  });
});

describe("a fault of the page in the browser", () => {
  it("blames no server and offers to reload", async () => {
    const { host } = await visit("/", () =>
      Promise.resolve(Object.assign(json({}), { json: () => Promise.reject(new RangeError("a fault")) })),
    );
    expect(host.textContent).toContain(
      "Something failed in the browser. What you saved is not affected. Reload the page; if it happens again, update the browser.",
    );
    expect(host.textContent).not.toContain("server");
    expect(host.querySelector("button")?.textContent).toBe("Reload the page");
  });
});

const LAZY_TIMEOUT_MS = 60_000;
// The root layout and the two small system pages the error page already needs; every other route, the session layout
// and the app shell included, loads its code when it is opened, so a signed-out visitor never downloads the shell.
const EAGER = new Set(["/", "*", "session-expired"]);

function walk(list: RouteObject[] | undefined): RouteObject[] {
  return (list ?? []).flatMap((route) => [route, ...walk(route.children)]);
}
const keyOf = (route: RouteObject) => route.id ?? route.path ?? (route.index ? "index" : "?");

describe("the route table", () => {
  it("loads every page when its route is opened", () => {
    const eager = walk(routes)
      .filter((route) => route.element !== undefined && !EAGER.has(keyOf(route)))
      .map(keyOf);
    expect(eager).toEqual([]);
  });

  it(
    "every lazy route resolves to a Component and nothing that belongs to the route itself",
    async () => {
      const lazy = walk(routes).filter((route) => route.lazy !== undefined);
      expect(lazy.length).toBeGreaterThan(50);
      for (const route of lazy) {
        const loaded = await (route.lazy as () => Promise<Record<string, unknown>>)();
        expect(typeof loaded.Component, keyOf(route)).toBe("function");
        for (const key of ["path", "id", "index", "children"])
          expect(loaded, keyOf(route)).not.toHaveProperty(key);
      }
    },
    LAZY_TIMEOUT_MS,
  );

  it("paints the pending element while the first page loads", () => {
    expect(routes[0]?.hydrateFallbackElement).toBeDefined();
  });

  it("a page whose code cannot be loaded shows the not-reachable page with a way to reload, never the start-up failure", async () => {
    const failing = routes.map((root) =>
      Object.assign({}, root, {
        children: root.children?.map((child) =>
          child.path === "sign-in"
            ? {
                path: "sign-in",
                lazy: () => Promise.reject(new TypeError("Failed to fetch dynamically imported module")),
              }
            : child,
        ),
      }),
    ) as RouteObject[];
    const { host } = await mountRouted(failing, "/sign-in");
    expect(host.querySelector("h1")?.textContent).toBe("Shoutory is not reachable right now");
    expect(host.querySelector("button")).not.toBeNull();
    expect(host.textContent).not.toContain("did not start");
  });
});

describe("while the guard waits", () => {
  it.each([
    ["299 ms", "", 299],
    ["301 ms", "Loading", 301],
  ])(
    "after %s the status region says %j, with its blocks only once it speaks",
    async (_name, label, elapsed) => {
      const { host } = await waitForSession("/", elapsed);
      const region = host.querySelector('[role="status"]');
      expect(region?.textContent).toBe(label);
      expect(region?.querySelector('[aria-hidden="true"]') !== null).toBe(label !== "");
    },
  );
});

async function waitForSession(path: string, elapsed: number) {
  vi.useFakeTimers();
  fetchStub = vi.fn(() => new Promise<Response>(() => undefined));
  vi.stubGlobal("fetch", fetchStub);
  const router = createMemoryRouter(routes, { initialEntries: [path] });
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => {
    root?.render(
      <I18nProvider i18n={i18n}>
        <RouterProvider router={router} />
      </I18nProvider>,
    );
  });
  await act(() => vi.advanceTimersByTimeAsync(elapsed));
  return { host };
}

describe("the frame the pending page paints", () => {
  // The start page is one of them: the signed-in frame replaces the loading one, so a narrow centred one would move.
  it.each(["/", "/w/w1", "/w/w1/settings/general", "/o/o1", "/admin", "/account/profile"])(
    "%s shows the app frame, a top bar and a rail, at once and outside the status region",
    async (path) => {
      const { host } = await waitForSession(path, 0);
      const bar = host.querySelector("header");
      const rail = host.querySelector("nav");
      expect(bar).not.toBeNull();
      expect(rail).not.toBeNull();
      expect(bar?.closest('[role="status"]')).toBeNull();
      expect(rail?.closest('[role="status"]')).toBeNull();
      expect(host.querySelector('main [role="status"][aria-busy="true"]')).not.toBeNull();
    },
  );

  it.each(["/invite#token-1", "/org-invite#token-1"])(
    "%s shows the sign-in frame, a main landmark with no top bar or rail, and the status region inside it",
    async (path) => {
      const { host } = await waitForSession(path, 0);
      expect(host.querySelector("header")).toBeNull();
      expect(host.querySelector("nav")).toBeNull();
      expect(host.querySelector('main [role="status"][aria-busy="true"]')).not.toBeNull();
    },
  );
});
