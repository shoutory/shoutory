import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { json, removeDirectory, temporaryDirectory } from "../../test/support/fakes.js";
import { printsBoth, runSignedIn } from "../../test/support/signed-in.js";
import { me, server, workspace } from "../../test/support/terminal.js";

let home = "";
beforeEach(async () => {
  home = await temporaryDirectory();
});
afterEach(() => removeDirectory(home));

const list = `GET /api/v1/workspaces/${workspace}/channels`;
const channel = (id: string, connection_state: string) => ({
  id,
  display_name: `Page ${id}`,
  provider_id: "fixture",
  connection_state,
});

const paged = (url: string) =>
  url.includes("cursor=next")
    ? json({ data: [channel("c2", "disabled")], meta: { next_cursor: null } })
    : json({ data: [channel("c1", "connected")], meta: { next_cursor: "next" } });

describe("channels list", () => {
  it("prints every page", async () => {
    const expected = ["c1", "Page c1", "connected", "c2", "disabled"];
    const routes = { [list]: (sent: { url: string }) => paged(sent.url) };
    await printsBoth(home, ["channels", "list"], routes, { expected, ids: ["c1", "c2"] });
  });

  it("asks which workspace when the sign-in reaches several", async () => {
    const other = { id: "01980000-0000-7000-8000-0000000000a1", name: "Other", scopes: [] };
    const two = { ...me.data, workspaces: [...me.data.workspaces, other] };
    const run = await runSignedIn(home, ["channels", "list"], {
      "GET /api/v1/me": () => json({ data: two }),
    });
    expect(run.exit).toBe(2);
    expect(run.written.stderr).toContain("--workspace");
    expect(run.written.stderr).toContain("Other");
  });

  it("takes no workspace id from the server that is not an id", async () => {
    const forged = { ...me.data, workspaces: [{ id: "x/../../y", name: "Canary", scopes: [] }] };
    const run = await runSignedIn(home, ["channels", "list"], {
      "GET /api/v1/me": () => json({ data: forged }),
    });
    expect(run.exit).toBe(1);
    expect(run.calls).toEqual(["GET /api/v1/me"]);
  });

  it("refuses a workspace id that is not an id, before any request", async () => {
    const run = await runSignedIn(home, ["channels", "list", "--workspace", "x/../y"], {});
    expect(run.exit).toBe(2);
    expect(run.requests).toEqual([]);
  });
});

/** A list that reads `before` first and `after` from the third look on. */
function changing(before: object[], after: object[]) {
  let looks = 0;
  return {
    [list]: () => json({ data: ++looks < 3 ? before : after, meta: { next_cursor: null } }),
  };
}

const connect = ["channels", "connect"];
const old = channel("c1", "connected");

describe("channels connect", () => {
  it.each([
    ["a new channel", [old], [old, channel("c2", "connected")], "Connected: Page c2"],
    ["one back from reconnect", [channel("c1", "needs_reconnect")], [old], "Connected: Page c1"],
    ["one that waits", [old], [old, channel("c2", "pending_confirmation")], "waiting for confirmation"],
  ])("ends with %s", async (_name, before, after, said) => {
    const run = await runSignedIn(home, connect, changing(before, after));
    expect(run.exit).toBe(0);
    expect(run.written.stdout).toContain(`${server}/w/${workspace}/channels`);
    expect(run.written.stdout).toContain(said);
    expect(run.written.both).not.toContain("shy_canary1");
  });

  it("prints the page before it opens it", async () => {
    const page = `${server}/w/${workspace}/channels`;
    let printed = "";
    const write = (chunk: string) => {
      printed += chunk;
    };
    const opened: { address: string | undefined; printedBefore: boolean }[] = [];
    const run = await runSignedIn(home, connect, changing([], [old]), {
      stdout: write,
      stderr: write,
      run: (_file, args) => {
        opened.push({ address: args.at(-1), printedBefore: printed.includes(page) });
        return Promise.resolve({ code: 0, stdout: "" });
      },
    });
    expect(run.exit).toBe(0);
    expect(opened).toEqual([{ address: page, printedBefore: true }]);
  });

  it("times out after ten minutes, looking every five seconds", async () => {
    const run = await runSignedIn(home, connect, changing([old], [old]));
    expect(run.exit).toBe(1);
    expect(run.written.stderr).toContain("10 minutes");
    expect(run.calls.filter((call) => call === list)).toHaveLength(121);
    expect(run.written.both).not.toContain("shy_canary1");
  });
});
