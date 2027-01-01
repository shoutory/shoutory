import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { closeApp, mountRouted } from "../../test/support/app";
import { ApiError } from "../http/client";
import { loadReasonWords } from "../i18n/reason-words";
import { SHELL_ROUTE_ID } from "../shell/shell-data";
import { ErrorPanel } from "./error-panel";

afterEach(closeApp);
beforeAll(() => loadReasonWords("en"));

const WS = "01900000-0000-7000-8000-000000000001";
const POST = "01900000-0000-7000-8000-000000000002";

async function panelAt(path: string, reason: string, permissions: string[]) {
  const error = new ApiError("conflict", 409, "req-1", { details: { reason } });
  const element = <ErrorPanel what="It did not happen" error={error} />;
  const { host } = await mountRouted(
    [
      {
        id: SHELL_ROUTE_ID,
        loader: () => ({ organizations: [], workspaces: [{ id: WS, permissions }], admin: false }),
        HydrateFallback: () => null,
        children: ["/w/:ws/queues", "/w/:ws/posts/:postId", "/w/:ws/posts/:postId/edit"].map((at) => ({
          path: at,
          element,
        })),
      },
    ],
    path,
  );
  expect(host.querySelector('[role="alert"]')).not.toBeNull();
  return host.querySelector('[role="alert"] a')?.getAttribute("href") ?? null;
}

describe("the link under a refusal", () => {
  it.each([
    [
      "goes to the entry's page with the route's ids",
      `/w/${WS}/posts/${POST}/edit`,
      "post_removed",
      [],
      `/w/${WS}/posts/${POST}`,
    ],
    [
      "is absent in the composer for a file it refused, which is mended there",
      `/w/${WS}/posts/${POST}/edit`,
      "media_unavailable",
      [],
      null,
    ],
    ["is absent where an id is missing", `/w/${WS}/queues`, "post_removed", [], null],
    ["is absent on the page itself", `/w/${WS}/posts/${POST}`, "post_removed", [], null],
    ["is absent for a page the person cannot open", `/w/${WS}/queues`, "scope_missing", [], null],
    [
      "is there for a page the person can open",
      `/w/${WS}/queues`,
      "scope_missing",
      ["developers.manage"],
      `/w/${WS}/settings/api-keys`,
    ],
    [
      "is absent for an agent policy the person cannot set, though the page opens to them",
      `/w/${WS}/queues`,
      "agent_policy_required",
      ["settings.manage"],
      null,
    ],
    [
      "goes to the agent policies for whoever may set them",
      `/w/${WS}/queues`,
      "agent_policy_required",
      ["developers.manage"],
      `/w/${WS}/settings/agents`,
    ],
  ])("%s", async (_name, path, reason, permissions, href) => {
    expect(await panelAt(path, reason, permissions)).toBe(href);
  });
});
