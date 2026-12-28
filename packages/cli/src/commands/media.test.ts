import { createHash } from "node:crypto";
import { truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  fakeTransport,
  json,
  localServer,
  removeDirectory,
  type Sent,
  temporaryDirectory,
} from "../../test/support/fakes.js";
import { runSignedIn } from "../../test/support/signed-in.js";
import { me, server, terminal, workspace } from "../../test/support/terminal.js";
import { saveCredential } from "../auth/store.js";
import { runCli } from "../cli.js";
import { systemTransport } from "../http.js";
import { putUpload } from "./media.js";

let home = "";
beforeEach(async () => {
  home = await temporaryDirectory();
});
afterEach(() => removeDirectory(home));

const id = "01980000-0000-7000-8000-000000000005";
const base = `/api/v1/workspaces/${workspace}/media`;
const settled = () => json({ data: { id, duplicate: false } });
const state =
  (name: string, reason: string | null = null) =>
  () =>
    json({ data: { id, mime: "image/png", state: name, reject_reason: reason } });
const registered = (more: object) => () => json({ data: { id, duplicate: false, ...more } }, 201);
const single = {
  [`POST ${base}`]: registered({ url: `${base}/${id}/original`, headers: { "content-type": "image/png" } }),
  [`PUT ${base}/${id}/original`]: () => json({ data: { id } }),
  [`POST ${base}/${id}/complete`]: settled,
  [`GET ${base}/${id}`]: state("ready"),
};

async function file(name: string, content = "0123456789"): Promise<string> {
  const path = join(home, name);
  await writeFile(path, content);
  return path;
}

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const bodyOf = (sent: Sent | undefined) => JSON.parse(sent?.body ?? "{}");

describe("media upload", () => {
  it("registers the file, sends it, completes it and prints the id", async () => {
    const run = await runSignedIn(home, ["media", "upload", await file("a.png")], single);
    expect(run.exit).toBe(0);
    expect(run.written.stdout).toContain(id);
    expect(run.calls.slice(1)).toEqual([
      `POST ${base}`,
      `PUT ${base}/${id}/original`,
      `POST ${base}/${id}/complete`,
      `GET ${base}/${id}`,
    ]);
    const declared = { byte_size: 10, file_name: "a.png", mime: "image/png", sha256: sha("0123456789") };
    expect(bodyOf(run.requests[1])).toEqual(declared);
    expect(run.requests[2]?.body).toBe("0123456789");
    const keys = [run.requests[1], run.requests[3]].map((sent) => sent?.headers.get("idempotency-key"));
    for (const key of keys) expect(key).toMatch(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
    expect(new Set(keys).size).toBe(2);
  });

  it("sends a large file in the parts the server sizes", async () => {
    const urls = (sent: Sent) =>
      json({
        data: {
          parts: bodyOf(sent).parts.map(({ number }: { number: number }) => ({
            number,
            url: `${base}/${id}/parts/${number}`,
            headers: {},
          })),
        },
      });
    const part = () => json({ data: {} });
    const run = await runSignedIn(home, ["media", "upload", await file("a.mp4")], {
      ...single,
      [`POST ${base}`]: registered({ part_size: 4 }),
      [`POST ${base}/${id}/parts`]: urls,
      [`PUT ${base}/${id}/parts/1`]: part,
      [`PUT ${base}/${id}/parts/2`]: part,
      [`PUT ${base}/${id}/parts/3`]: part,
    });
    expect(run.exit).toBe(0);
    const asked = bodyOf(run.requests.find((sent) => sent.url.endsWith("/parts")));
    expect(asked.parts).toEqual(
      ["0123", "4567", "89"].map((text, at) => ({ number: at + 1, sha256: sha(text) })),
    );
    const sent = run.requests.filter((request) => request.method === "PUT").map((request) => request.body);
    expect(sent).toEqual(["0123", "4567", "89"]);
  });

  it("sends nothing the workspace already holds", async () => {
    const run = await runSignedIn(home, ["media", "upload", await file("a.png")], {
      [`POST ${base}`]: registered({ duplicate: true }),
    });
    expect(run.exit).toBe(0);
    expect(run.written.stdout).toContain(id);
    expect(run.calls.slice(1)).toEqual([`POST ${base}`]);
  });
});

const parts = `${base}/${id}/parts`;
const partTarget = (number: number) => ({ number, url: `${parts}/${number}`, headers: {} });
const renewed = () => json({ access_token: "tok-new", refresh_token: "ref-new", expires_in: 900 });

/** A server for a file of two parts, whose first one takes as long as `firstPart` says. */
function partServer(firstPart: () => Promise<void>) {
  const answers: Record<string, () => Response> = {
    "/api/auth/oauth2/token": renewed,
    "/api/v1/me": () => json(me),
    [base]: registered({ part_size: 5 }),
    [parts]: () => json({ data: { parts: [partTarget(1), partTarget(2)] } }),
    [`${base}/${id}/complete`]: settled,
    [`${base}/${id}`]: state("ready"),
  };
  return fakeTransport(async ({ url }) => {
    const { pathname } = new URL(url);
    if (pathname === `${parts}/1`) await firstPart();
    return answers[pathname]?.() ?? json({ data: {} });
  });
}

describe("an upload of more than 20 parts", () => {
  it("asks for the addresses in groups of 20", async () => {
    const numbers = Array.from({ length: 21 }, (_unused, at) => at + 1);
    const addresses = (sent: Sent) =>
      json({
        data: { parts: bodyOf(sent).parts.map(({ number }: { number: number }) => partTarget(number)) },
      });
    const run = await runSignedIn(home, ["media", "upload", await file("a.mp4", "x".repeat(21))], {
      ...single,
      [`POST ${base}`]: registered({ part_size: 1 }),
      [`POST ${parts}`]: addresses,
      ...Object.fromEntries(numbers.map((number) => [`PUT ${parts}/${number}`, () => json({ data: {} })])),
    });
    expect(run.exit).toBe(0);
    const groups = run.requests.filter((sent) => sent.url.endsWith("/parts")).map(bodyOf);
    expect(groups.map((group) => group.parts.length)).toEqual([20, 1]);
    expect(run.calls.filter((call) => call.startsWith("PUT"))).toHaveLength(21);
  });
});

describe("a slow upload in parts", () => {
  it("renews the sign-in between parts when the token runs out", async () => {
    const path = await file("a.mp4");
    const { transport, requests } = partServer(() => deps.sleep(60_000));
    const { deps } = terminal(home, { transport });
    const token = { accessToken: "tok-old", refreshToken: "ref-old", expiresAt: deps.now() + 60_000 };
    await saveCredential(deps, { server, kind: "oauth", clientId: "shoutory-cli", ...token });
    await expect(runCli(["media", "upload", path], deps)).resolves.toBe(0);
    const bearer = requests
      .filter((sent) => sent.url.startsWith(`${server}${parts}/`))
      .map((sent) => sent.headers.get("authorization"));
    expect(bearer).toEqual(["Bearer tok-old", "Bearer tok-new"]);
  });
});

describe("an upload of a file that is not there", () => {
  it("names the path and asks to check it, before any request", async () => {
    const path = join(home, "mistyped.png");
    const run = await runSignedIn(home, ["media", "upload", path], {});
    expect(run.exit).toBe(6);
    expect(run.written.stderr).toContain(`no file at ${path}; check the path`);
    expect(run.requests).toEqual([]);
  });
});

describe("an upload the server settles differently", () => {
  const live = "01980000-0000-7000-8000-000000000006";

  // Another upload of the same file finished first: `complete` answers with that one, and ours is gone.
  it("waits for and prints the medium `complete` answers with", async () => {
    const run = await runSignedIn(home, ["media", "upload", await file("a.png"), "--json"], {
      ...single,
      [`POST ${base}/${id}/complete`]: () => json({ data: { id: live, duplicate: true } }),
      [`GET ${base}/${live}`]: state("ready"),
      [`GET ${base}/${id}`]: () => json({ error: { code: "not_found", message: "Not found." } }, 404),
    });
    expect(run.exit).toBe(0);
    expect(JSON.parse(run.written.stdout)).toEqual({ id: live, duplicate: true });
  });

  const consumed = () => {
    const details = { reason: "idempotency_key_consumed" };
    return json({ error: { code: "conflict", message: "It conflicts.", details } }, 409);
  };

  it("S registers with a new key when a lost try is followed by a used-up key", async () => {
    let tries = 0;
    const run = await runSignedIn(home, ["media", "upload", await file("a.png")], {
      ...single,
      [`POST ${base}`]: () => {
        tries += 1;
        if (tries === 1) throw new TypeError("fetch failed", { cause: { code: "ECONNRESET" } });
        return (tries === 2 ? consumed() : single[`POST ${base}`]?.()) ?? consumed();
      },
    });
    expect([run.exit, tries]).toEqual([0, 3]);
  });

  it.each([
    ["once, and the upload goes on", 1, 0, 2],
    ["twice, and the upload is given up", 2, 6, 2],
  ])("registers with a new key when the key was used up %s", async (_name, times, exit, registers) => {
    let left = times;
    const run = await runSignedIn(home, ["media", "upload", await file("a.png")], {
      ...single,
      [`POST ${base}`]: () => (left-- > 0 ? consumed() : single[`POST ${base}`]?.()) ?? consumed(),
    });
    expect(run.exit).toBe(exit);
    const keys = run.requests
      .filter((sent) => sent.method === "POST" && sent.url.endsWith("/media"))
      .map((sent) => sent.headers.get("idempotency-key"));
    expect(keys).toHaveLength(registers);
    expect(new Set(keys).size).toBe(registers);
  });
});

describe("waiting for an uploaded file", () => {
  it("ends with the reason when the file is rejected", async () => {
    const run = await runSignedIn(home, ["media", "upload", await file("a.png")], {
      ...single,
      [`GET ${base}/${id}`]: state("rejected", "not_an_image"),
    });
    expect(run.exit).toBe(6);
    expect(run.written.stderr).toContain("not_an_image");
  });

  it.each([
    ["type_mismatch", "the file is not what its name says"],
    ["infected", "the file failed the virus check"],
  ])("says in words why %s was refused", async (reason, words) => {
    const run = await runSignedIn(home, ["media", "upload", await file("a.png")], {
      ...single,
      [`GET ${base}/${id}`]: state("rejected", reason),
    });
    expect(run.written.stderr).toContain(`the file was rejected: ${words}`);
    expect(run.written.stderr).not.toContain(reason);
  });

  it("gives up after ten minutes of processing, naming the id", async () => {
    const run = await runSignedIn(home, ["media", "upload", await file("a.png")], {
      ...single,
      [`GET ${base}/${id}`]: state("processing"),
    });
    expect(run.exit).toBe(1);
    expect(run.written.stderr).toContain(id);
    expect(run.calls.filter((call) => call === `GET ${base}/${id}`)).toHaveLength(300);
  });
});

const MIB = 1024 * 1024;

/** A file of this many bytes that holds nothing, so none of them is written. */
async function ofSize(name: string, bytes: number): Promise<string> {
  const path = await file(name, "");
  await truncate(path, bytes);
  return path;
}

describe("a file the server would not take", () => {
  it.each([
    ["an image over 64 MiB", "big.png", 64 * MIB + 1],
    ["a video over 5 GiB", "big.mp4", 5 * 1024 * MIB + 1],
    ["an empty file", "empty.mp4", 0],
    ["a kind it does not take", "a.pdf", 10],
  ])("is refused before any request: %s", async (_name, name, bytes) => {
    const run = await runSignedIn(home, ["media", "upload", await ofSize(name, bytes)], {});
    expect(run.exit).toBe(6);
    expect(run.requests).toEqual([]);
  });

  it("is not an image of exactly 64 MiB", async () => {
    const path = await ofSize("big.png", 64 * MIB);
    const run = await runSignedIn(home, ["media", "upload", path], {
      [`POST ${base}`]: registered({ duplicate: true }),
    });
    expect(run.exit).toBe(0);
  });
});

const bytes = new Uint8Array([1, 2, 3]);
const presigned = "https://storage.example.test/bucket/object?X-Amz-Signature=sig-canary1";

function upload(origin: string, status = 200) {
  const { transport, requests } = fakeTransport(() => new Response(null, { status }));
  const api = { server: new URL(origin), transport, token: "tok-canary1" };
  return { api, requests };
}

describe("an upload to the storage server", () => {
  it("carries only the listed headers, never the sign-in", async () => {
    const { api, requests } = upload("https://example.test");
    const headers = {
      "content-type": "image/png",
      authorization: "Bearer listed",
      cookie: "a=b",
    };
    await putUpload(api, { url: presigned, headers }, bytes);
    expect(requests[0]?.headers.get("content-type")).toBe("image/png");
    expect(requests[0]?.headers.get("authorization")).toBeNull();
    expect(requests[0]?.headers.get("cookie")).toBeNull();
  });

  it("does not follow a redirect", async () => {
    const other = await localServer(200);
    const storage = await localServer(307, { location: `${other.url}/taken` });
    try {
      const api = { server: new URL("http://localhost:3000"), transport: systemTransport };
      const target = { url: `${storage.url}/object`, headers: {} };
      await expect(putUpload(api, target, bytes)).rejects.toThrow();
      expect(other.received).toHaveLength(0);
    } finally {
      await Promise.all([storage.close(), other.close()]);
    }
  });

  it("is refused over plain http when the server is not on this computer", async () => {
    const { api, requests } = upload("https://example.test");
    const target = { url: "http://storage.example.test/object", headers: {} };
    await expect(putUpload(api, target, bytes)).rejects.toThrow(/https/);
    expect(requests).toHaveLength(0);
  });

  it("is allowed over plain http when the server is on this computer", async () => {
    const { api, requests } = upload("http://localhost:3000");
    await putUpload(api, { url: "http://localhost:9000/object", headers: {} }, bytes);
    expect(requests[0]?.headers.get("authorization")).toBeNull();
  });

  it("keeps the address, which signs the upload, out of the error", async () => {
    const { api } = upload("https://example.test", 403);
    const failed = putUpload(api, { url: presigned, headers: {} }, bytes);
    await expect(failed).rejects.toThrow();
    await expect(failed).rejects.not.toThrow(/sig-canary1|storage\.example/);
  });

  it("keeps the sign-in when the address is on the server itself", async () => {
    const { api, requests } = upload("https://example.test");
    await putUpload(api, { url: "/api/v1/workspaces/w/media/m/original", headers: {} }, bytes);
    expect(requests[0]?.url).toBe("https://example.test/api/v1/workspaces/w/media/m/original");
    expect(requests[0]?.headers.get("authorization")).toBe("Bearer tok-canary1");
  });
});
