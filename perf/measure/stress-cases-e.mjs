// The stress cases of the run with limited disks, memory and processor: both volumes filled to the last byte while the
// stack is under load, and many large videos uploaded at once. Each one only observes: what it concludes is in
// `stress.mjs`, and what it saw is written to a file before that, however far the case got.
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { request as httpsRequest } from "node:https";
import { APP_URL, summary } from "../baseline/api-latency.mjs";
import { disturbed, exchange, noisePng, PROBE_EVERY_MS, principal, unanswered } from "./stress-cases-c.mjs";
import {
  AFTER_FAULT_SECONDS,
  APIS,
  addressOf,
  aftermath,
  concluded,
  containers,
  dbNow,
  observing,
  postsPath,
  publishing,
  rows,
  STEADY_MS,
  startOf,
  until,
  workersOf,
} from "./stress-world.mjs";
import { ATTEMPTS_SQL, PUBLICATION_TIMES_SQL, UPLOADING_SQL } from "./write-notes.mjs";

const HOLD_SECONDS = 60;
const HOLD_ROUND_SECONDS = 10;
const DATABASE_BACK_SECONDS = 180;
// Both disks filled, held and freed, and the database started again.
const DISKS_SECONDS = 2 * (HOLD_SECONDS + 30) + DATABASE_BACK_SECONDS;

/** The most the full disks' load lasts. Its phase limit is worked out from this. */
export const LIMITS_LOAD_SECONDS = {
  case9: STEADY_MS / 1000 + DISKS_SECONDS + AFTER_FAULT_SECONDS,
};

const DISKS = ["database", "media"];
// The system's words, or its code, which is what the app logs of a refused storage call.
const NO_SPACE = /no space left on device|\bENOSPC\b/i;
const APP_SERVICES = ["shoutory", "shoutory2", "worker"];
const JSON_HEADERS = { "content-type": "application/json", "x-shoutory-client": "web" };

const webOf = (world) => ({ ...JSON_HEADERS, origin: world.origin, cookie: world.helper });
const keyed = () => ({ "idempotency-key": randomUUID() });
const sha256Of = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** The paths a copy's log says it answered with 500. */
export function serverErrors(log) {
  return log.split("\n").flatMap((line) => {
    const [, json] = /^\S+ (\{.*\})\s*$/.exec(line) ?? [];
    if (!json) return [];
    const { msg, method, path, status } = JSON.parse(json);
    if (msg !== "request" || status !== 500) return [];
    return [`${method} ${new URL(path, "http://relative.invalid").pathname} answered 500`];
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// Case 9: the database's volume and the media volume are filled while posts are written, then freed.

const inside = (world, service, script) =>
  world.docker("exec", containers(world, service)[0], "sh", "-c", script);

// Writes until there is no room, into one more file: what a running stack frees meanwhile is taken again.
const fill = (world, disk, round) =>
  inside(world, "keeper", `dd if=/dev/zero of=/disks/${disk}/fill-${round} bs=64k 2>&1; true`);

const usedPercent = (world, disk) =>
  Number(inside(world, "keeper", `df -P /disks/${disk} | tail -1`).trim().split(/\s+/)[4].replace("%", ""));

// A small picture registered and sent, as a client does it; each answer's status is what the case judges.
async function writeMedia(world, evidence) {
  const { workspace } = world.targets[0];
  const image = noisePng(64);
  const declared = { file_name: "full.png", mime: "image/png", byte_size: image.length };
  const registered = await exchange(world, {
    method: "POST",
    path: `/api/v1/workspaces/${workspace}/media`,
    headers: { ...webOf(world), ...keyed() },
    body: JSON.stringify({ ...declared, sha256: sha256Of(image) }),
  });
  const answers = [{ what: "register media", status: registered.status, ms: registered.ms }];
  if (registered.status === 201) {
    const upload = new URL(JSON.parse(registered.text).data.url, APP_URL);
    const sent = await exchange(world, {
      method: "PUT",
      path: `${upload.pathname}${upload.search}`,
      headers: { ...webOf(world), "content-type": "application/octet-stream" },
      body: image,
    });
    answers.push({ what: "upload media", status: sent.status, ms: sent.ms });
    if (sent.status === 200) {
      evidence.stored.push({ id: JSON.parse(registered.text).data.id, sha256: sha256Of(image) });
    }
  }
  evidence.requests.push(...unanswered("write on a full disk", answers));
  return answers.map((one) => one.status);
}

/** Completes and downloads each stored file, and says on it whether it came back as it was sent. */
export async function readBack(world, stored) {
  const { workspace } = world.targets[0];
  for (const one of stored) {
    const path = `/api/v1/workspaces/${workspace}/media/${one.id}`;
    const headers = { ...webOf(world), ...keyed() };
    const done = await exchange(world, { method: "POST", path: `${path}/complete`, headers });
    const read = await exchange(world, { path: `${path}/original`, headers: webOf(world) });
    if (done.status !== 200) one.read = `completing it answered ${done.status}`;
    else if (read.status !== 200) one.read = `reading it answered ${read.status}`;
    else one.read = sha256Of(read.bytes) === one.sha256 ? "as sent" : "other bytes";
  }
}

const isRunning = (world, id) => world.docker("inspect", "-f", "{{.State.Running}}", id).trim() === "true";

// The database may have stopped for want of room. It is started again, and the harness connects anew.
async function databaseBack(world) {
  const [id] = containers(world, "postgres");
  if (!isRunning(world, id)) world.docker("start", id);
  world.databaseHost = addressOf(world, id).trim();
  await world.reconnect();
  await until(
    world,
    async () => (await exchange(world, { path: "/readyz" })).status === 200,
    "a ready app",
    DATABASE_BACK_SECONDS,
  );
  return true;
}

/**
 * The "no space left" lines of the service that owns a disk: the database's, or the apps' for the media. The database
 * writes its log to a file on the volume this case fills, and to its container's output when it cannot.
 */
export function noSpaceSaid(world, disk) {
  const database = disk === "database";
  const said = (database ? ["postgres"] : APP_SERVICES).flatMap((service) =>
    containers(world, service).map((id) => world.logsOfBoth(id)),
  );
  if (database) said.push(inside(world, "postgres", "cat $PGDATA/log/* 2>/dev/null; true"));
  return said.flatMap((text) => text.split("\n")).filter((line) => NO_SPACE.test(line)).length;
}

async function fillAndFree(world, seen, evidence, disk) {
  const found = { disk, filled: false, freed: false, writes: [] };
  evidence.disks.push(found);
  const saidBefore = noSpaceSaid(world, disk);
  const from = seen.requests.length;
  try {
    for (let round = 0; round < HOLD_SECONDS / HOLD_ROUND_SECONDS; round += 1) {
      fill(world, disk, round);
      found.filled ||= usedPercent(world, disk) === 100;
      found.writes.push(...(await writeMedia(world, evidence)));
      await world.sleep(HOLD_ROUND_SECONDS * 1000);
    }
  } finally {
    inside(world, "keeper", `rm -f /disks/${disk}/fill-*`);
    found.freed = usedPercent(world, disk) < 100;
    found.loadRefused = seen.requests.slice(from).filter((one) => one.status === 503).length;
    if (disk === "database") evidence.databaseBack = await databaseBack(world);
    found.noSpace = noSpaceSaid(world, disk) - saidBefore;
  }
}

const CHECKPOINTS_SQL =
  "SELECT num_requested::int AS asked, num_timed::int AS timed FROM pg_stat_checkpointer";
const OLDEST_SQL = `SELECT extract(epoch FROM clock_timestamp() - xact_start)::float8 AS seconds
  FROM pg_stat_activity WHERE xact_start IS NOT NULL AND pid <> pg_backend_pid() ORDER BY xact_start LIMIT 1`;

// The database stops answering during this case, so the reading takes a new session and goes on; what failed is counted.
function watchOldest(world) {
  const seen = { seconds: 0, failed: 0 };
  let over = false;
  const loop = async () => {
    let session;
    while (!over) {
      try {
        session ??= await world.connect();
        const [found] = (await session.query(OLDEST_SQL)).rows;
        seen.seconds = Math.max(seen.seconds, found?.seconds ?? 0);
      } catch {
        seen.failed += 1;
        await session?.end().catch(() => undefined);
        session = undefined;
      }
      await new Promise((done) => setTimeout(done, 1000));
    }
    await session?.end().catch(() => undefined);
  };
  const running = loop();
  return {
    async stop() {
      over = true;
      await running;
      return seen;
    },
  };
}

const answered500 = (world) =>
  APIS.flatMap((one) => containers(world, one.service)).flatMap((id) => serverErrors(world.logsOf(id)));

// The counters start again after a crash, so a smaller figure than before is itself the figure since.
const since = (after, before) => (after >= before ? after - before : after);

export async function disksFullPhase(run, world) {
  const seen = startOf(world);
  const evidence = { case: 9, cuts: [], requests: seen.requests, disks: [], stored: [], answered500: [] };
  await observing({ run, seen, world }, "case-9", evidence, async () => {
    const [before] = await rows(world, CHECKPOINTS_SQL);
    const oldest = watchOldest(world);
    try {
      await disturbed(world, "case9", evidence, DISKS_SECONDS, () =>
        publishing(world, seen, async () => {
          // One file stored while there is room, so there is something to lose.
          await writeMedia(world, evidence);
          for (const disk of DISKS) await fillAndFree(world, seen, evidence, disk);
        }),
      );
    } finally {
      const found = await oldest.stop();
      Object.assign(evidence, { oldestSeconds: found.seconds, readingsFailed: found.failed });
    }
    const [after] = await rows(world, CHECKPOINTS_SQL);
    evidence.checkpoints = {
      asked: since(after.asked, before.asked),
      timed: since(after.timed, before.timed),
    };
    evidence.answered500 = answered500(world);
    Object.assign(evidence, await aftermath(world, seen));
    await readBack(world, evidence.stored);
  });
  await concluded(run, "case-9", evidence);
}

// ---------------------------------------------------------------------------------------------------------------------
// Case 12: sixteen posts with a 100 MiB video each, published at once, then again with each worker on a quarter of a
// processor. A worker sends one video at a time, since it holds the file in memory while it goes out.

const VIDEO_BYTES = 100 * 1024 * 1024;
const POSTS_AT_ONCE = 16;
const VIDEO_WORKERS = 2;
const WORKER_CPUS = "0.25";
const READY_SECONDS = 300;
const PUBLISH_SECONDS = 600;
// A post published now is admitted by the next tick, up to 30 s later, and its file is read before it goes out.
const HOLD_SECONDS_AT_MOST = 75;
const CPU_STAT = "process.stdout.write(require('node:fs').readFileSync('/sys/fs/cgroup/cpu.stat','utf8'))";
// A workspace number past those of the other suites' webhooks.
const VIDEO_NUMBER = 200;
const PROBE_ADDRESS = "198.18.0.12";
const CLIP = new URL("../../apps/api/test/fixtures/h264.mp4", import.meta.url);
const HOLD_UPLOADS = { host: "video.bsky.app", method: "POST", path: "/xrpc/app.bsky.video.uploadVideo" };

/** A video of `size` bytes: the clip, then a box of the MP4 format that holds nothing and that players skip. */
export function paddedVideo(clip, size) {
  const made = Buffer.alloc(size);
  clip.copy(made);
  made.writeUInt32BE(size - clip.length, clip.length);
  made.write("free", clip.length + 4);
  return made;
}

/** The parts of an upload, numbered from one, each with the digest it is signed for. */
export const partsOf = (bytes, partSize) =>
  Array.from({ length: Math.ceil(bytes.length / partSize) }, (_, at) => {
    const body = bytes.subarray(at * partSize, (at + 1) * partSize);
    return { number: at + 1, body, sha256: sha256Of(body) };
  });

/** The periods a cgroup's `cpu.stat` says it was held back in, or null where no limit is counted. */
export const throttledOf = (stat) => {
  const found = /^nr_throttled (\d+)/m.exec(stat);
  return found ? Number(found[1]) : null;
};

// A simulator host's page, asked as a browser at the published port would: the name goes in the certificate and `Host`.
function consent(world, url) {
  const { port, caPath } = world.simulatorModule.simulators();
  const { hostname, pathname, search } = new URL(url);
  return new Promise((done, failed) => {
    const sent = httpsRequest(
      {
        host: "127.0.0.1",
        port,
        servername: hostname,
        headers: { host: hostname },
        path: `${pathname}${search}`,
        ca: readFileSync(caPath),
      },
      (answer) => {
        answer.resume();
        done(answer.headers.location);
      },
    );
    sent.on("error", failed);
    sent.end();
  });
}

export const posted = async (world, path, body) =>
  (await world.call("POST", path, body, world.helper)).json?.data;

// A publish by a session names the version it read, as the app does.
export const publishRead = (world, posts, { id, version_id: version }) =>
  world.call("POST", `${posts}/${id}/publish`, {}, world.helper, { "if-match": `"${version}"` });

// The wizard's three steps: start, the provider's consent page, and the callback it sends the browser to.
export async function connectBluesky(world, workspace) {
  const start = `/api/v1/workspaces/${workspace}/connect/bluesky/start`;
  const { authorize_url: url } = await posted(world, start, { login_hint: "alice.example" });
  const back = new URL(await consent(world, url));
  const done = await exchange(world, {
    path: `${back.pathname}${back.search}`,
    headers: { cookie: world.helper },
  });
  const channel = new URL(done.headers.location ?? "/", APP_URL).searchParams.get("channel");
  if (!channel) throw new Error(`connecting Bluesky answered ${done.status} with no channel`);
  return channel;
}

const STATE_SQL = "SELECT state FROM app.media_assets WHERE id = $1";

async function uploadVideoFile(world, base) {
  const video = paddedVideo(readFileSync(CLIP), VIDEO_BYTES);
  const declared = { file_name: "large.mp4", mime: "video/mp4", byte_size: video.length };
  const media = await posted(world, `${base}/media`, { ...declared, sha256: sha256Of(video) });
  const parts = partsOf(video, media.part_size);
  const listed = parts.map(({ number, sha256 }) => ({ number, sha256 }));
  const signed = await posted(world, `${base}/media/${media.id}/parts`, { parts: listed });
  for (const part of signed.parts) {
    const { body } = parts[part.number - 1];
    const url = new URL(part.url, APP_URL);
    const put = await exchange(world, {
      method: "PUT",
      path: `${url.pathname}${url.search}`,
      headers: { ...webOf(world), ...part.headers, "content-length": body.length },
      body,
    });
    if (put.status !== 200) throw new Error(`part ${part.number} answered ${put.status}`);
  }
  await posted(world, `${base}/media/${media.id}/complete`);
  await until(
    world,
    async () => (await rows(world, STATE_SQL, [media.id]))[0]?.state === "ready",
    "a ready video",
    READY_SECONDS,
  );
  return media.id;
}

async function videoWorld(world) {
  const { workspace } = await world.newWorkspace("stress video", VIDEO_NUMBER);
  const channel = await connectBluesky(world, workspace);
  const base = `/api/v1/workspaces/${workspace}`;
  const media = await uploadVideoFile(world, base);
  return { workspace, channel, base, media };
}

const videoDraft = ({ channel, media }) => ({
  draft: {
    variants: [
      {
        channel_id: channel,
        locale: null,
        post_type: "video",
        text: `video m-${randomUUID()}`,
        parts: [],
        settings: {},
        media: [{ media_id: media, alt_text: null, crop: null }],
      },
    ],
  },
});

async function draftsFor(world, made) {
  const drafts = [];
  while (drafts.length < POSTS_AT_ONCE) drafts.push(await posted(world, postsPath(made), videoDraft(made)));
  return drafts;
}

const PUBLICATIONS_SQL = `SELECT o.id, o.state FROM app.operations o
  JOIN app.post_variants v ON v.workspace_id = o.workspace_id AND v.id = o.variant_id
  WHERE v.workspace_id = $1 AND v.post_id = ANY ($2::uuid[]) AND o.kind = 'publish'`;
const ENDED = new Set(["published", "failed", "missed", "unknown_external_state", "needs_human"]);
// A lease that ran out: the send is left unsettled, or a claim that had not begun to send goes back to waiting.
const LOST_SQL = `SELECT count(DISTINCT operation_id)::int AS lost FROM (
    SELECT operation_id, state, lag(state) OVER (PARTITION BY operation_id ORDER BY at) AS was
      FROM public.perf_writes WHERE kind = 'operations' AND operation_id = ANY ($1::uuid[])) w
  WHERE state = 'unknown_external_state' OR (was = 'claimed' AND state = 'pending')`;

const copiesOf = (world) => [
  ...APIS.map((one) => ({ copy: one.name, id: containers(world, one.service)[0] })),
  ...workersOf(world).map((one) => ({ copy: one.name, id: one.id })),
];

const inspected = (world, id) => {
  const [killed, restarts] = world
    .docker("inspect", "-f", "{{.State.OOMKilled}} {{.RestartCount}}", id)
    .trim()
    .split(" ");
  return { killed: killed === "true", restarts: Number(restarts) };
};

/**
 * Uploads wait at the provider's door until each worker has one there: how many were there, from how many workers,
 * and the most from any one.
 */
export async function heldUploads(world, drafts) {
  const seen = { held: 0, workers: 0, mostByOne: 0 };
  const enough = () => seen.held >= VIDEO_WORKERS && seen.workers >= VIDEO_WORKERS;
  for (let left = HOLD_SECONDS_AT_MOST * 2; left > 0 && !enough(); left -= 1) {
    await world.sleep(500);
    const { held } = (await world.control({ do: "state" })).bluesky;
    const byWorker = await rows(world, UPLOADING_SQL, [drafts]);
    seen.held = Math.max(seen.held, held);
    seen.workers = Math.max(seen.workers, byWorker.length);
    seen.mostByOne = Math.max(seen.mostByOne, ...byWorker.map((one) => one.count));
  }
  return seen;
}

// Watches the copies, and a probe beside them, until every publication of the pass has ended.
async function watched(world, evidence, made, drafts, probe) {
  const ids = copiesOf(world).map((one) => one.id);
  const stop = Date.now() + PUBLISH_SECONDS * 1000;
  for (let turn = 0; ; turn += 1) {
    if (probe) await probe();
    if (turn % 4 === 0) {
      const held = ids.map((id) => world.memory(id));
      evidence.memoryPeakMiB = Math.max(evidence.memoryPeakMiB, ...held);
    }
    const found = await rows(world, PUBLICATIONS_SQL, [made.workspace, drafts]);
    const ended = found.length >= drafts.length && found.every((one) => ENDED.has(one.state));
    if (ended || Date.now() >= stop) return found;
    await world.sleep(PROBE_EVERY_MS);
  }
}

async function videoPass(world, evidence, made, pass, { hold, probe }) {
  const posts = await draftsFor(world, made);
  const drafts = posts.map((post) => post.id);
  const began = await dbNow(world);
  if (hold) await world.control({ do: "hold", rule: HOLD_UPLOADS });
  try {
    await Promise.all(posts.map((post) => publishRead(world, postsPath(made), post)));
    if (hold) evidence.atProvider = await heldUploads(world, drafts);
  } finally {
    if (hold) await world.control({ do: "hold", rule: null });
  }
  const found = await watched(world, evidence, made, drafts, probe);
  evidence.passes.push({
    pass,
    asked: drafts.length,
    published: found.filter((one) => one.state === "published").length,
    seconds: Math.round(((await dbNow(world)) - began) / 1000),
    timeline: await rows(world, PUBLICATION_TIMES_SQL, [drafts, began / 1000]),
    attempts: await rows(world, ATTEMPTS_SQL, [drafts, began / 1000]),
  });
  return found.map((one) => one.id);
}

// Another person reads their own posts meanwhile; the figures are of their reads alone.
async function probeOf(world, evidence) {
  const person = await principal(world, "stress video probe", 1, PROBE_ADDRESS);
  const headers = { authorization: `Bearer ${person.keys[0]}`, "x-forwarded-for": PROBE_ADDRESS };
  const answers = [];
  return async () => {
    const answer = await exchange(world, {
      path: `${postsPath({ workspace: person.workspace })}?limit=1`,
      headers,
    });
    answers.push(answer);
    evidence.requests.push(...unanswered("probe", [answer]));
    evidence.probe = {
      answered: answers.filter((one) => one.status > 0).length,
      failed: answers.filter((one) => one.status !== 200).length,
      p95Ms: summary(answers.map((one) => one.ms))?.p95 ?? null,
    };
  };
}

// The image has no shell, so its own Node reads the container's count.
const throttled = (world, id) => throttledOf(world.docker("exec", id, "/nodejs/bin/node", "-e", CPU_STAT));

// Each worker is given a quarter of a processor for the work and each api one, and all of the machine's again after
// it; how often each worker was held back before and after says whether the limit was one.
async function onSlowProcessors(world, evidence, work) {
  const workers = workersOf(world);
  const slowed = new Set(workers.map((one) => one.id));
  const ids = copiesOf(world).map((one) => one.id);
  const every = world.docker("info", "--format", "{{.NCPU}}").trim();
  try {
    for (const id of ids) world.docker("update", "--cpus", slowed.has(id) ? WORKER_CPUS : "1", id);
    const before = workers.map((one) => throttled(world, one.id));
    const done = await work();
    evidence.throttled = workers.map((one, at) => ({
      copy: one.name,
      before: before[at],
      after: throttled(world, one.id),
    }));
    return done;
  } finally {
    for (const id of ids) world.docker("update", "--cpus", every, id);
  }
}

export async function largeUploadsPhase(run, world) {
  const probe = { answered: 0, failed: 0, p95Ms: null };
  const evidence = { case: 12, cuts: [], requests: [], load: { scenarios: {} }, passes: [], probe };
  const atProvider = { held: 0, workers: 0, mostByOne: 0 };
  Object.assign(evidence, { atProvider, throttled: [], memoryPeakMiB: 0, copies: [] });
  await observing({ run, world }, "case-12", evidence, async () => {
    const made = await videoWorld(world);
    const copies = copiesOf(world);
    const before = copies.map((one) => inspected(world, one.id));
    await videoPass(world, evidence, made, "free", { hold: true });
    const read = await probeOf(world, evidence);
    const slowed = await onSlowProcessors(world, evidence, () =>
      videoPass(world, evidence, made, "a quarter of a processor", { probe: read }),
    );
    evidence.leasesLost = (await rows(world, LOST_SQL, [slowed]))[0].lost;
    evidence.copies = copies.map((one, at) => {
      const after = inspected(world, one.id);
      return { copy: one.copy, killed: after.killed, restarted: after.restarts - before[at].restarts };
    });
  });
  await concluded(run, "case-12", evidence);
}
