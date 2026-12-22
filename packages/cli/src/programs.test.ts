import { describe, expect, it } from "vitest";
import { lockDownDirectory, openBrowser, runProgram, type System } from "./programs.js";

const address = "https://example.test/device";

function recording(platform: NodeJS.Platform, stdout = "") {
  const calls: (readonly [string, readonly string[]])[] = [];
  const system: System = {
    platform,
    env: { SystemRoot: "C:\\Windows" },
    run: (file, args) => {
      calls.push([file, args]);
      return Promise.resolve({ code: 0, stdout });
    },
  };
  return { system, calls };
}

describe("running another program", () => {
  it("takes only a full path", async () => {
    await expect(runProgram("node", ["--version"])).rejects.toThrow(/absolute/);
  });

  it("passes an argument as it is, with no shell to read it", async () => {
    const argument = "a&b|c;$(x) %PATH%";
    const script = "process.stdout.write(process.argv[1])";
    await expect(runProgram(process.execPath, ["-e", script, argument])).resolves.toEqual({
      code: 0,
      stdout: argument,
    });
  });
});

describe("starting a program without waiting for it", () => {
  it.each([
    ["has started", process.execPath, 0],
    ["is not there", `${process.execPath}-missing`, 1],
  ])("answers when it %s", async (_name, file, code) => {
    await expect(runProgram(file, ["-e", ""], { detached: true })).resolves.toEqual({ code, stdout: "" });
  });
});

describe("opening the browser", () => {
  it.each([
    ["win32", "C:\\Windows\\System32\\rundll32.exe", ["url.dll,FileProtocolHandler", address]],
    ["darwin", "/usr/bin/open", [address]],
    ["linux", "/usr/bin/xdg-open", [address]],
  ] as const)("names the system's own opener on %s", async (platform, file, args) => {
    const { system, calls } = recording(platform);
    await openBrowser(system, address);
    expect(calls).toEqual([[file, args]]);
  });
});

describe("a SystemRoot that does not name a local folder in full", () => {
  it.each([undefined, "", "Windows", ".\\Windows", "C:Windows", "\\Windows", "\\\\host\\share\\Windows"])(
    "starts nothing: %j",
    async (root) => {
      const { system, calls } = recording("win32");
      const broken = { ...system, env: { SystemRoot: root } };
      await expect(openBrowser(broken, address)).rejects.toThrow(/SystemRoot/);
      await expect(lockDownDirectory(broken, "C:\\config\\shoutory")).rejects.toThrow(/SystemRoot/);
      expect(calls).toEqual([]);
    },
  );
});

describe("locking a directory down on Windows", () => {
  // A reset comes first: removing inherited rights alone keeps a right someone granted on the folder itself.
  it("drops every other right and grants only the person's own account", async () => {
    const { system, calls } = recording("win32", '"host\\user","S-1-5-21-1"\r\n');
    await lockDownDirectory(system, "C:\\config\\shoutory");
    expect(calls).toEqual([
      ["C:\\Windows\\System32\\whoami.exe", ["/user", "/fo", "csv", "/nh"]],
      ["C:\\Windows\\System32\\icacls.exe", ["C:\\config\\shoutory", "/reset"]],
      [
        "C:\\Windows\\System32\\icacls.exe",
        ["C:\\config\\shoutory", "/inheritance:r", "/grant:r", "*S-1-5-21-1:(OI)(CI)F"],
      ],
    ]);
  });
});
