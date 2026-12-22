import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { processAsset } from "../../../src/jobs/media/pipeline.js";
import {
  buildCli,
  type CliWorld,
  expectNoSecrets,
  login,
  type Machine,
  machine,
  type Ran,
  removeMachines,
  startCliWorld,
  store,
  stored,
} from "../../support/cli-world.js";
import { mintKey, type Planted, plantOperation, plantPost } from "../../support/public-posts-world.js";

// The built command line against the real server: what only the two together can show. Logins are approved through the
// routes the approval page calls.

// Only the video tools are stood in for, as in the multipart tests: the host of the tests need not have them.
vi.mock("node:child_process", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:child_process")>();
  return { ...original, spawn: vi.fn(original.spawn) };
});
const fixture = (path: string) => readFileSync(new URL(`../../fixtures/${path}`, import.meta.url));
async function recordedVideoTools(): Promise<void> {
  const real = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  const probe = fixture("ffprobe/h264.mp4.json").toString("utf8");
  vi.mocked(spawn).mockImplementationOnce((_command, _args, options) =>
    real.spawn(process.execPath, ["-e", `process.stdout.write(${JSON.stringify(probe)})`], options as never),
  );
  vi.mocked(spawn).mockImplementationOnce((_command, args, options) => {
    const out = JSON.stringify((args as string[]).at(-1));
    const script = `require("node:fs").writeFileSync(${out},"copy")`;
    return real.spawn(process.execPath, ["-e", script], options as never);
  });
}

let cli: CliWorld;
beforeAll(async () => {
  buildCli();
  cli = await startCliWorld();
}, 180_000);
afterAll(async () => {
  await removeMachines();
  await cli.close();
});

const owner = () => cli.w.owner;
const signedInMachine = async (flags: string[] = []): Promise<Machine> => {
  const on = await machine(cli);
  await login(cli, on, owner(), flags);
  return on;
};
const revokeTheApp = async () => {
  const headers = { cookie: owner().cookie };
  const path = "/api/me/connected-apps/clients/shoutory-cli";
  expect((await cli.w.fx.request(path, { method: "DELETE", headers })).status, "revoke").toBe(200);
};
const toldToSignIn = (ran: Ran) => {
  expect(ran.exit).toBe(3);
  expect(ran.stderr).toContain("Sign in again with shoutory-cli login.");
};

describe("a login of the command line", () => {
  it("is approved in the browser, named by whoami, and logout ends that machine's token alone", async () => {
    const first = await signedInMachine();
    const second = await signedInMachine();
    const who = await first.run(["whoami"]);
    expect([who.exit, who.stderr]).toEqual([0, ""]);
    expect(who.stdout).toContain(cli.w.ws);
    const kept = await stored(first);
    const out = await first.run(["logout"]);
    expect([out.exit, out.stdout]).toEqual([0, "Signed out.\n"]);
    // The token as it was, put back, to see that the server no longer takes it.
    await store(first, kept);
    toldToSignIn(await first.run(["whoami"]));
    expect((await second.run(["whoami"])).exit).toBe(0);
  }, 120_000);

  it("ends on every machine when the app is revoked", async () => {
    const machines = [await signedInMachine(), await signedInMachine()];
    await revokeTheApp();
    for (const on of machines) toldToSignIn(await on.run(["whoami"]));
  }, 120_000);

  it("that was revoked is told to sign in, and leaves a newer login working", async () => {
    const old = await signedInMachine();
    await revokeTheApp();
    const newer = await signedInMachine();
    // Run out, so that the old machine sends its ended refresh token, as it would an hour later.
    await store(old, { ...(await stored(old)), expiresAt: 0 });
    const refused = await old.run(["whoami"]);
    expect(refused.exit).toBe(3);
    expect(refused.stderr).toContain("sign in again with shoutory-cli login");
    await store(newer, { ...(await stored(newer)), expiresAt: 0 });
    const still = await newer.run(["whoami"]);
    expect([still.exit, still.stderr]).toEqual([0, ""]);
  }, 120_000);
});

const stateOf = async (post: string) =>
  (await cli.w.fx.admin((a) => a.query("SELECT status FROM app.posts WHERE id = $1", [post]))).rows[0]
    ?.status as string;

describe("posts delete", () => {
  it("needs the scope and the policy, and then deletes a published post", async () => {
    const published = await plantPost(cli.w, "published");
    const on = await signedInMachine();
    const remove = () => on.run(["posts", "delete", published.post, "--yes"]);
    const noScope = await remove();
    expect(noScope.exit).toBe(4);
    expect(noScope.stderr).toContain(`login --server ${cli.origin} --allow-delete`);
    await login(cli, on, owner(), ["--allow-delete"]);
    const noPolicy = await remove();
    expect(noPolicy.exit).toBe(4);
    expect(noPolicy.stderr).toContain("Settings > Agents");
    expect(await stateOf(published.post)).toBe("published");
    await cli.w.fx.admin((a) =>
      a.query(
        "UPDATE app.agent_policies SET allowed_kinds = array_append(allowed_kinds, 'delete') WHERE workspace_id = $1",
        [cli.w.ws],
      ),
    );
    const done = await remove();
    expect([done.exit, done.stderr]).toEqual([0, ""]);
    expect(done.stdout).toContain(`Deletion asked for: post ${published.post}`);
  }, 120_000);
});

// A 2x2 picture: the smallest file that takes the single upload.
const picture = () =>
  sharp({ create: { width: 2, height: 2, channels: 3, background: "#336699" } })
    .png()
    .toBuffer();
const SINGLE_LIMIT = 64 * 1024 * 1024;

const assetState = async (id: string) =>
  (await cli.w.fx.admin((a) => a.query("SELECT state FROM app.media_assets WHERE id = $1", [id]))).rows[0]
    ?.state as string;

describe("media upload", () => {
  let on: Machine;
  beforeAll(async () => {
    on = await signedInMachine();
    const deps = { pool: cli.w.fx.db.pool("worker"), storage: cli.storage, scratchDir: tmpdir() };
    const video = { ffprobe: process.execPath, ffmpeg: process.execPath };
    cli.processUpload = async (workspace, id) => {
      const found = await cli.w.fx.admin((a) =>
        a.query("SELECT mime FROM app.media_assets WHERE id = $1", [id]),
      );
      const isVideo = found.rows[0]?.mime?.startsWith("video/") === true;
      if (isVideo) await recordedVideoTools();
      await processAsset({ ...deps, video }, workspace, id);
    };
  }, 120_000);

  const upload = async (name: string, bytes: Buffer, size = bytes.length) => {
    const file = join(on.home, name);
    await writeFile(file, bytes);
    await truncate(file, size);
    return on.run(["media", "upload", file]);
  };
  const readyId = async (ran: Ran) => {
    expect([ran.exit, ran.stderr]).toEqual([0, ""]);
    const id = /^Uploaded (\S+)$/m.exec(ran.stdout)?.[1] ?? "";
    expect(await assetState(id)).toBe("ready");
  };

  it("prints the id of a ready file, sent whole", async () => {
    await readyId(await upload("small.png", await picture()));
  }, 120_000);

  it("prints the id of a ready file, sent in parts", async () => {
    // One byte over the single limit, as a sparse file: the video's bytes and then zeros.
    await readyId(await upload("large.mp4", fixture("h264.mp4"), SINGLE_LIMIT + 1));
    expect([...cli.addresses].some((address) => address.endsWith("/parts/5"))).toBe(true);
  }, 300_000);

  it("ends with the reason when the server rejects the file", async () => {
    const ran = await upload("broken.png", Buffer.from("not a picture"));
    expect(ran.exit).toBe(6);
    expect(ran.stderr).toMatch(/^error: the file was rejected: (?!no reason given)\S+/);
  }, 120_000);
});

// A published root, then a second part that failed before it reached the provider.
async function partial(): Promise<Planted> {
  const post = await plantPost(cli.w, "published");
  const part = await plantOperation(cli.w, post, cli.w.channel, "failed");
  await cli.w.fx.admin(async (a) => {
    await a.query("BEGIN");
    await a.query("SET LOCAL session_replication_role = replica");
    await a.query("UPDATE app.operations SET part_index = 1, effect = 'none' WHERE id = $1", [part]);
    await a.query("UPDATE app.posts SET status = 'partially_published' WHERE id = $1", [post.post]);
    await a.query(
      'UPDATE app.post_versions SET snapshot = jsonb_set(snapshot, \'{draft,variants,0,parts}\', \'[{"kind":"thread_reply","text":"one"}]\') WHERE id = $1',
      [post.version],
    );
    await a.query("COMMIT");
  });
  return post;
}

describe("posts resume", () => {
  it("says which part each target goes on from, and sends no published part again", async () => {
    const post = await partial();
    const on = await signedInMachine();
    const ran = await on.run(["posts", "resume", post.post, "--channel", cli.w.channel]);
    expect([ran.exit, ran.stderr]).toEqual([0, ""]);
    expect(ran.stdout).toContain("  default: goes on from part 2\n");
    const sends = await cli.w.fx.admin((a) =>
      a.query(
        "SELECT part_index, state FROM app.operations WHERE variant_id = $1 AND kind = 'publish' ORDER BY part_index, created_at",
        [post.variant],
      ),
    );
    expect(sends.rows.map((row) => [row.part_index, row.state])).toEqual([
      [0, "published"],
      [1, "failed"],
      [1, "pending"],
    ]);
  }, 120_000);
});

describe("everything the runs above printed and the server logged", () => {
  it("holds no token, key, device code or upload address", async () => {
    const key = await mintKey(cli.w, ["posts:read"]);
    cli.secrets.set(key.key, "key");
    const on = await machine(cli);
    const signedIn = await on.run(["login", "--server", cli.origin, "--key", "--json"], { stdin: key.key });
    expect([signedIn.exit, signedIn.stderr]).toEqual([0, ""]);
    expect((await on.run(["whoami"])).exit).toBe(0);
    expectNoSecrets(cli);
  }, 120_000);
});
