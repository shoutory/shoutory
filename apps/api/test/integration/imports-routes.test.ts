import { randomUUID } from "node:crypto";
import { SealedSecret } from "@shoutory/core/crypto";
import { writeCsv } from "@shoutory/core/export/csv";
import { COLUMNS, IMPORT_LIMITS } from "@shoutory/core/import/columns";
import { parseImportFile } from "@shoutory/core/import/csv";
import { manifestSchema } from "@shoutory/provider-sdk/manifest";
import { fixtureOAuthManifest } from "@shoutory/testkit/fixture-oauth/manifest";
import { createFixtureAdapter } from "@shoutory/testkit/fixture-provider/adapter";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { plantPolicy } from "../support/board-plant.js";
import { leaks } from "../support/canary.js";
import { drainImport } from "../support/import-drain.js";
import {
  addWorkspaceMember,
  seedChannel,
  seedLimits,
  seedOrganization,
  seedWorkspace,
  signedUser,
} from "../support/tenancy.js";
import { type Fixture, PEPPER, startFixture, WEB } from "./auth/harness.js";

// The bulk import routes: what another workspace's ids answer, who may call each route, the key of the commit, what a
// log never holds, and the rows that fail at validation or at commit because their channel is not connected.
type User = { id: string; cookie: string };
const manifest = manifestSchema.parse({
  ...fixtureOAuthManifest,
  providerDefault: { max_length: 280, sensitive: false, tag: "x", title: "", first_comment: "" },
  settingsAllowed: { tag: ["x", "y"] },
});
const adapter = createFixtureAdapter({ baseUrl: "http://127.0.0.1:1", clientId: "c" });
// The same network run on a server of the channel's own, which states its limits.
const { egressHosts: _, ...hosted } = manifest;
const onInstance = {
  ...hosted,
  id: "fixture_instance",
  egressHostSource: "channel" as const,
  capabilities: [...hosted.capabilities, "video" as const],
};
const providers = {
  fixture_oauth: { adapter, manifest },
  fixture_instance: { adapter, manifest: onInstance },
};
let fx: Fixture;
let ws: string;
let other: string;
let channel: string;
let theirChannel: string;
const users: Record<string, User> = {};
const user = (name: string): User => {
  const found = users[name];
  if (!found) throw new Error(`no user ${name}`);
  return found;
};
const SEATS = ["owner", "admin", "editor", "approver", "viewer"] as const;
const base = (workspace: string) => `/api/v1/workspaces/${workspace}`;
let counter = 0;
// A file travels as raw text, so it goes to the app directly; the fixture's request helper would wrap it in JSON.
let nextHost = 0;
const send = (
  who: User,
  method: string,
  path: string,
  body?: string | Uint8Array,
  headers: Record<string, string> = {},
) =>
  fx.app.request(
    path,
    {
      method,
      headers: { ...WEB, cookie: who.cookie, ...headers },
      ...(body === undefined ? {} : { body }),
    },
    { incoming: { socket: { remoteAddress: `192.0.2.${(++nextHost % 250) + 1}` } } },
  );
const errorOf = async (answer: Response) =>
  ((await answer.json()) as { error?: { code: string; details?: Record<string, unknown> } }).error;
const dataOf = async (answer: Response) => ((await answer.json()) as { data: Record<string, unknown> }).data;

const HEADER = "channels,local_date,local_time,text,time_zone,fold,media_ids,labels,campaign";
const line = (cells: Partial<Record<string, string>>) =>
  [
    cells.channels ?? channel,
    cells.local_date ?? "2031-06-01",
    cells.local_time ?? "09:00",
    cells.text ?? "hello",
    cells.time_zone ?? "",
    cells.fold ?? "",
    cells.media_ids ?? "",
    cells.labels ?? "",
    cells.campaign ?? "",
  ].join(",");
const file = (...lines: string[]) => [HEADER, ...lines].join("\n");

async function upload(who: User, workspace: string, text: string, name = `posts-${++counter}.csv`) {
  return send(who, "PUT", `${base(workspace)}/imports?file_name=${name}`, text, {
    "content-type": "text/csv; charset=utf-8",
    "content-length": String(Buffer.byteLength(text)),
  });
}
async function staged(who: User, workspace: string, text: string): Promise<string> {
  const made = await upload(who, workspace, text);
  expect(made.status).toBe(201);
  return (await dataOf(made)).id as string;
}
// A request only moves the job on; the worker steps it queued run here, and the answer is the job as it stands after them.
const settled = async (who: User, request: Response, job: string, workspace: string) => {
  if (!request.ok || workspace !== ws) return request;
  await drainImport(fx, { providers }, job);
  return send(who, "GET", `${base(ws)}/imports/${job}`);
};
const validate = async (who: User, job: string, workspace = ws) =>
  settled(who, await send(who, "POST", `${base(workspace)}/imports/${job}/validate`), job, workspace);
const commit = async (
  who: User,
  job: string,
  headers: Record<string, string> = { "idempotency-key": `import-key-${job}` },
  mode = "schedule",
) =>
  settled(
    who,
    await send(who, "POST", `${base(ws)}/imports/${job}/commit`, JSON.stringify({ mode }), {
      "content-type": "application/json",
      ...headers,
    }),
    job,
    ws,
  );
const rowsOf = async (who: User, job: string, only = "") => {
  const answer = await send(who, "GET", `${base(ws)}/imports/${job}/rows${only}`);
  return ((await answer.json()) as { data: { items: Record<string, unknown>[] } }).data.items;
};

beforeAll(async () => {
  fx = await startFixture({
    channels: {
      providers,
      fetch,
      pepper: new SealedSecret(PEPPER),
    },
  });
  const founder = await signedUser(fx, "import-org");
  ws = await seedWorkspace(fx, await seedOrganization(fx, founder.id));
  for (const seatName of SEATS) {
    users[seatName] = await signedUser(fx, `import-${seatName}`);
    await addWorkspaceMember(fx, ws, user(seatName).id, seatName);
  }
  users.foreign = await signedUser(fx, "import-foreign");
  other = await seedWorkspace(fx, await seedOrganization(fx, user("foreign").id));
  await addWorkspaceMember(fx, other, user("foreign").id, "owner");
  channel = await seedChannel(fx, ws, "connected", "import-c1", "fixture_oauth");
  theirChannel = await seedChannel(fx, other, "connected", "import-c2", "fixture_oauth");
});
afterAll(() => fx.close());
// A workspace holds ten open jobs at most, so each test starts with none.
afterEach(() =>
  fx.admin((client) =>
    client.query("DELETE FROM app.import_jobs WHERE workspace_id = ANY ($1::uuid[])", [[ws, other]]),
  ),
);

describe("a row for a channel whose server states its limits", () => {
  it("is refused by the job that checks the file when its text is past them", async () => {
    const own = await seedChannel(fx, ws, "connected", "import-own", "fixture_instance");
    await seedLimits(fx, ws, own, { textLength: 10 });
    const job = await staged(user("editor"), ws, file(line({ channels: own, text: "x".repeat(11) })));
    await validate(user("editor"), job);
    const [row] = await rowsOf(user("editor"), job, "?only=invalid");
    expect(row?.errors).toEqual([expect.objectContaining({ column: "text" })]);
  });
});

describe("another workspace's channel, medium, label and campaign", () => {
  async function theirs() {
    const ids = { medium: randomUUID(), label: randomUUID(), campaign: randomUUID() };
    const name = `Theirs ${ids.label}`;
    await fx.admin(async (client) => {
      await client.query(
        `INSERT INTO app.media_assets (id, workspace_id, object_key, file_name, source, created_by, state, sha256)
         VALUES ($1::uuid, $2::uuid, 'ws/' || $2::text || '/' || $1::text || '/1/original', 'theirs.png', 'upload',
           $3::uuid, 'ready', sha256(convert_to($1::text, 'UTF8')))`,
        [ids.medium, other, user("foreign").id],
      );
      await client.query(
        "INSERT INTO app.labels (id, workspace_id, name, colour) VALUES ($1, $2, $3, 'red')",
        [ids.label, other, name],
      );
      await client.query(
        "INSERT INTO app.campaigns (id, workspace_id, name, colour) VALUES ($1, $2, $3, 'green')",
        [ids.campaign, other, name],
      );
    });
    return { ...ids, name };
  }
  const CELLS: [string, string, (t: Awaited<ReturnType<typeof theirs>>) => Record<string, string>][] = [
    ["channel", "unknown_channel", () => ({ channels: theirChannel })],
    ["medium", "unknown_media", (t) => ({ media_ids: t.medium })],
    ["label", "unknown_label", (t) => ({ labels: t.name })],
    ["campaign", "unknown_campaign", (t) => ({ campaign: t.name })],
  ];
  const MISSING: Record<string, Record<string, string>> = {
    channel: { channels: randomUUID() },
    medium: { media_ids: randomUUID() },
    label: { labels: "No such label" },
    campaign: { campaign: "No such campaign" },
  };
  it.each(CELLS)("a foreign %s answers %s, exactly as a missing one", async (what, reason, cells) => {
    const [foreign, missing] = [
      await staged(user("editor"), ws, file(line(cells(await theirs())))),
      await staged(user("editor"), ws, file(line(MISSING[what] ?? {}))),
    ];
    await validate(user("editor"), foreign);
    await validate(user("editor"), missing);
    const [a, b] = [
      await rowsOf(user("editor"), foreign, "?only=invalid"),
      await rowsOf(user("editor"), missing, "?only=invalid"),
    ];
    expect(a[0]?.errors).toEqual([{ reason, column: expect.any(String) }]);
    expect(a[0]?.errors).toEqual(b[0]?.errors);
  });

  it("the same file uploaded in two workspaces stages two jobs", async () => {
    const same = file(line({ text: "same file in two workspaces" }));
    const [mine, theirsJob] = [
      await upload(user("editor"), ws, same, "same.csv"),
      await upload(user("foreign"), other, same, "same.csv"),
    ];
    expect([mine.status, theirsJob.status]).toEqual([201, 201]);
    expect((await dataOf(mine)).id).not.toBe((await dataOf(theirsJob)).id);
  });
});

interface Route {
  name: string;
  method: "GET" | "POST" | "PUT" | "DELETE";
  path: (job: string) => string;
  write: boolean;
}
const ROUTES: Route[] = [
  { name: "template", method: "GET", path: () => "/imports/template.csv", write: false },
  { name: "job", method: "GET", path: (job) => `/imports/${job}`, write: false },
  { name: "rows", method: "GET", path: (job) => `/imports/${job}/rows`, write: false },
  { name: "validate", method: "POST", path: (job) => `/imports/${job}/validate`, write: true },
  { name: "commit", method: "POST", path: (job) => `/imports/${job}/commit`, write: true },
  { name: "cancel", method: "DELETE", path: (job) => `/imports/${job}`, write: true },
];
const MAY_EDIT: Record<string, boolean> = {
  owner: true,
  admin: true,
  editor: true,
  approver: false,
  viewer: false,
};
const call = (who: User, route: Route, job: string, workspace: string) =>
  send(
    who,
    route.method,
    `${base(workspace)}${route.path(job)}`,
    route.name === "commit" ? JSON.stringify({ mode: "schedule" }) : undefined,
    {
      "idempotency-key": `key-${++counter}`,
      ...(route.name === "commit" ? { "content-type": "application/json" } : {}),
    },
  );
const routeNamed = (name: string): Route => {
  const found = ROUTES.find((one) => one.name === name);
  if (!found) throw new Error(`no route ${name}`);
  return found;
};

describe("who may call the import routes", () => {
  it.each(SEATS)("%s may upload only with posts.edit", async (seatName) => {
    const answered = await upload(user(seatName), ws, file(line({ text: `seat ${seatName}` })));
    if (MAY_EDIT[seatName]) return expect(answered.status).toBe(201);
    expect([answered.status, (await errorOf(answered))?.code]).toEqual([403, "forbidden"]);
  });

  const CASES = ROUTES.flatMap((route) => SEATS.map((seatName) => [route.name, seatName] as const));
  it.each(CASES)(
    "%s: %s is allowed or answers 403 by the permission the route needs",
    async (name, seatName) => {
      const route = routeNamed(name);
      const job = await staged(user("owner"), ws, file(line({ text: `${name} ${seatName}` })));
      if (name !== "validate") await validate(user("owner"), job);
      const answered = await call(user(seatName), route, job, ws);
      if (route.write && !MAY_EDIT[seatName]) {
        expect([answered.status, (await errorOf(answered))?.code]).toEqual([403, "forbidden"]);
      } else {
        expect(answered.status).toBeLessThan(300);
      }
    },
  );
});

describe("a job of another workspace and the key of a commit", () => {
  const JOB_ROUTES = ROUTES.filter((route) => route.name !== "template").map((route) => route.name);
  it.each(JOB_ROUTES)("%s answers not_found for a job of another workspace", async (name) => {
    const route = routeNamed(name);
    const theirJob = await staged(
      user("foreign"),
      other,
      file(line({ channels: theirChannel, text: `foreign ${name}` })),
    );
    const answered = await call(user("owner"), route, theirJob, ws);
    expect([answered.status, (await errorOf(answered))?.code]).toEqual([404, "not_found"]);
    expect((await send(user("foreign"), "GET", `${base(other)}/imports/${theirJob}/rows`)).status).toBe(200);
  });

  it("a commit without an Idempotency-Key is 400 idempotency_key_required and imports nothing", async () => {
    const job = await staged(user("owner"), ws, file(line({ text: "no key" })));
    await validate(user("owner"), job);
    const refused = await commit(user("owner"), job, {});
    const error = await errorOf(refused);
    expect([refused.status, error?.code, error?.details?.reason]).toEqual([
      400,
      "validation_failed",
      "idempotency_key_required",
    ]);
    expect((await rowsOf(user("owner"), job))[0]?.post_id).toBeNull();
  });

  it("a commit sent twice under one key answers the same JSON, marked as a replay, and makes one post", async () => {
    const job = await staged(user("owner"), ws, file(line({ text: "replayed commit" })));
    await validate(user("owner"), job);
    const sendCommit = () =>
      send(user("owner"), "POST", `${base(ws)}/imports/${job}/commit`, JSON.stringify({ mode: "schedule" }), {
        "content-type": "application/json",
        "idempotency-key": `import-replay-${job}`,
      });
    const first = await sendCommit();
    const second = await sendCommit();
    expect([first.status, second.status]).toEqual([200, 200]);
    expect([first.headers.get("idempotent-replayed"), second.headers.get("idempotent-replayed")]).toEqual([
      null,
      "true",
    ]);
    expect(await second.json()).toEqual(await first.json());
    await drainImport(fx, { providers }, job);
    expect((await importedOf(job)).filter((row) => row.origin === "csv")).toHaveLength(1);
    const keyed = await fx.admin(async (client) =>
      JSON.stringify((await client.query("SELECT t::text AS row FROM app.idempotency_keys AS t")).rows),
    );
    expect(leaks(keyed, [user("owner").cookie.split("=").slice(1).join("=")])).toEqual([]);
  });
});

describe("what a log never holds", () => {
  const CANARY = "import-canary-value-0001";
  const FORMS = [
    CANARY,
    encodeURIComponent(CANARY),
    Buffer.from(CANARY).toString("hex"),
    Buffer.from(CANARY).toString("base64"),
    JSON.stringify(CANARY).slice(1, -1),
  ];
  it("a cell of a refused file and a cell of a failed request never reach the log", async () => {
    const refused = await upload(user("editor"), ws, `channels,${CANARY}\nx,y\n`);
    expect(refused.status).toBe(422);
    const job = await staged(user("editor"), ws, file(line({ text: CANARY, labels: CANARY })));
    await validate(user("editor"), job);
    const failed = await fx.request(
      `${base(ws)}/imports/${job}/validate`,
      { method: "POST", headers: { cookie: user("editor").cookie } },
      fx.appOn("postgres://shoutory_app:none@127.0.0.1:1/none"),
    );
    expect(failed.status).toBeGreaterThanOrEqual(500);
    const logged = fx.logged.join("\n");
    for (const form of FORMS) expect(logged).not.toContain(form);
  });
});

describe("a row whose channel is not connected", () => {
  it("is invalid at validation with channel_not_connected, and the other rows import", async () => {
    const off = await seedChannel(fx, ws, "disabled", "import-off", "fixture_oauth");
    const job = await staged(
      user("editor"),
      ws,
      file(line({ text: "on" }), line({ channels: off, text: "off" })),
    );
    const answered = await validate(user("editor"), job);
    expect(await dataOf(answered)).toMatchObject({ state: "validated", total: 2, valid: 1, invalid: 1 });
    expect((await rowsOf(user("editor"), job, "?only=invalid"))[0]?.errors).toEqual([
      { reason: "channel_not_connected", column: "channels" },
    ]);
    const done = await commit(user("editor"), job);
    expect(await dataOf(done)).toMatchObject({ state: "done", imported: 1, failed: 0 });
  });

  it("is marked commit_error when the channel is disabled after validation, and the other rows import", async () => {
    const soon = await seedChannel(fx, ws, "connected", "import-soon-off", "fixture_oauth");
    const job = await staged(
      user("editor"),
      ws,
      file(line({ text: "stays" }), line({ channels: soon, text: "goes" })),
    );
    await validate(user("editor"), job);
    await fx.admin((client) =>
      client.query(
        "UPDATE app.channels SET connection_state = 'disabled', state_reason = 'admin_disabled' WHERE id = $1",
        [soon],
      ),
    );
    const done = await commit(user("editor"), job);
    expect(await dataOf(done)).toMatchObject({ state: "done", imported: 1, failed: 1 });
    const items = await rowsOf(user("editor"), job);
    expect(items.map((item) => [item.post_id === null, item.commit_error])).toEqual([
      [false, null],
      [true, "channel_not_connected"],
    ]);
  });
});

const jobsOf = async (workspace = ws) =>
  (
    await fx.admin((client) =>
      client.query("SELECT count(*)::int AS n FROM app.import_jobs WHERE workspace_id = $1", [workspace]),
    )
  ).rows[0].n as number;
const raw = (bytes: Uint8Array | string, name = `raw-${++counter}.csv`, declared?: number) =>
  send(user("editor"), "PUT", `${base(ws)}/imports?file_name=${name}`, bytes, {
    "content-type": "text/csv",
    "content-length": String(declared ?? Buffer.byteLength(bytes)),
  });
const refusal = async (answer: Response) => {
  const error = await errorOf(answer.clone());
  return [answer.status, error?.code, error?.details?.reason] as const;
};

describe("the header of the file", () => {
  const CASES: [string, string, string, string[] | undefined][] = [
    ["a missing required column", "local_date,local_time,text", "missing_column", ["channels"]],
    ["an unknown column", `${HEADER},colour`, "unknown_column", ["colour"]],
    ["a repeated column", `${HEADER},text`, "repeated_column", ["text"]],
  ];
  it.each(CASES)(
    "%s refuses the file, names the expected columns and stages nothing",
    async (_name, header, reason, columns) => {
      const answered = await raw(
        `${header}\n${header
          .split(",")
          .map(() => "x")
          .join(",")}\n`,
      );
      expect(await refusal(answered)).toEqual([422, "unprocessable_content", reason]);
      const details = (await errorOf(answered))?.details;
      expect(details?.columns).toEqual(columns);
      expect(details?.expected).toEqual(expect.arrayContaining(HEADER.split(",")));
      expect(await jobsOf()).toBe(0);
    },
  );

  it.each([
    ["reordered columns", `text,local_time,local_date,channels\nhello,09:00,2031-06-01,${channel}`],
    [
      "differing case and surrounding spaces",
      ` Channels , LOCAL_DATE,local_time ,TEXT\n${channel},2031-06-01,09:00,hello`,
    ],
    [
      "the error file's last column",
      `channels,local_date,local_time,text,errors\n${channel},2031-06-01,09:00,hello,in_the_past`,
    ],
  ])("%s pass", async (_name, text) => {
    expect((await raw(text)).status).toBe(201);
  });
});

const rowsOf200 = (count: number) => Array.from({ length: count }, (_, at) => line({ text: `row ${at}` }));
const REFUSED: [string, () => Response | Promise<Response>, [number, string, string | undefined]][] = [
  [
    "Windows-1256 text",
    () => raw(Buffer.from([0x63, 0xc7, 0xe1, 0xe3, 0x0a])),
    [422, "unprocessable_content", "not_utf8"],
  ],
  [
    "UTF-16 without a byte order mark",
    () => raw(Buffer.from(file(line({})), "utf16le")),
    [422, "unprocessable_content", "contains_nul"],
  ],
  [
    "a NUL in a cell",
    () => raw(file(line({ text: "a\u0000b" }))),
    [422, "unprocessable_content", "contains_nul"],
  ],
  [
    "a header with no known column",
    () => raw("foo,bar\n1,2\n"),
    [422, "unprocessable_content", "no_known_column"],
  ],
  ["a header and nothing else", () => raw(`${HEADER}\n`), [422, "unprocessable_content", "no_rows"]],
  [
    "a row of control characters that would not fit when stored",
    () => raw(file(line({ text: "\u0001".repeat(16000) }))),
    [422, "unprocessable_content", "record_too_large"],
  ],
  ["501 rows", () => raw(file(...rowsOf200(501))), [422, "unprocessable_content", "file_too_many_rows"]],
  [
    "a bad row after row 501",
    () => raw(`${file(...rowsOf200(501))}\n"unclosed,quote`),
    [422, "unprocessable_content", "file_too_many_rows"],
  ],
  [
    "2 MiB and one byte",
    () => raw(Buffer.alloc(2 * 1024 * 1024 + 1, 0x61)),
    [413, "payload_too_large", undefined],
  ],
  [
    "a body longer than its content-length",
    () => raw(file(line({ text: "x".repeat(200) })), "lying.csv", 40),
    [413, "payload_too_large", undefined],
  ],
  [
    "no content-length",
    () =>
      send(user("editor"), "PUT", `${base(ws)}/imports?file_name=none.csv`, file(line({})), {
        "content-type": "text/csv",
        "content-length": "",
      }),
    [400, "validation_failed", undefined],
  ],
  [
    "a file name over 200 characters",
    () => raw(file(line({})), "n".repeat(201)),
    [400, "validation_failed", undefined],
  ],
];

describe("a file the upload refuses before anything is staged", () => {
  it.each(REFUSED)("%s", async (_name, send_, expected) => {
    expect(await refusal(await send_())).toEqual(expected);
    expect(await jobsOf()).toBe(0);
  });

  it.each([
    ["a file with a byte order mark", `﻿${file(line({ text: "with bom" }))}`],
    ["a file without one", file(line({ text: "without bom" }))],
  ])("%s is accepted", async (_name, text) => {
    expect((await raw(text)).status).toBe(201);
  });
});

describe("validation and the rows list", () => {
  it("a file of valid and invalid rows is told row by row, and the counts add up", async () => {
    const job = await staged(
      user("editor"),
      ws,
      file(
        line({ text: "fine" }),
        line({ local_date: "2000-01-01" }),
        line({ local_date: "2031-1-1" }),
        line({ labels: "No such label" }),
      ),
    );
    expect(await dataOf(await validate(user("editor"), job))).toMatchObject({
      state: "validated",
      total: 4,
      valid: 1,
      invalid: 3,
    });
    const invalid = await rowsOf(user("editor"), job, "?only=invalid");
    expect(invalid.map((item) => [item.row_no, item.valid, item.errors])).toEqual([
      [2, false, [{ reason: "in_the_past", column: "local_time" }]],
      [3, false, [{ reason: "bad_date", column: "local_date", form: expect.any(String) }]],
      [4, false, [{ reason: "unknown_label", column: "labels" }]],
    ]);
    expect(await postsMade(job)).toBe(0);
  });

  it("the rows list pages by cursor", async () => {
    const job = await staged(
      user("editor"),
      ws,
      file(line({ text: "a" }), line({ text: "b" }), line({ text: "c" })),
    );
    await validate(user("editor"), job);
    const first = await send(user("editor"), "GET", `${base(ws)}/imports/${job}/rows?limit=2`);
    const page = (await dataOf(first)) as { items: { row_no: number }[]; next_cursor: number | null };
    expect([page.items.map((item) => item.row_no), page.next_cursor]).toEqual([[1, 2], 2]);
    const second = await send(user("editor"), "GET", `${base(ws)}/imports/${job}/rows?limit=2&cursor=2`);
    const rest = (await dataOf(second)) as { items: { row_no: number }[]; next_cursor: number | null };
    expect([rest.items.map((item) => item.row_no), rest.next_cursor]).toEqual([[3], null]);
  });
});

const startsWithBom = (bytes: Uint8Array) => bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
const postsMade = async (job: string) =>
  (
    await fx.admin((client) =>
      client.query(
        "SELECT count(*)::int AS n FROM app.import_rows WHERE job_id = $1 AND post_id IS NOT NULL",
        [job],
      ),
    )
  ).rows[0].n as number;

describe("the job", () => {
  it("answers its state, file name and counts to a viewer", async () => {
    const job = await staged(
      user("editor"),
      ws,
      file(line({ text: "job a" }), line({ local_date: "2000-01-01" })),
    );
    const read = async () => dataOf(await send(user("viewer"), "GET", `${base(ws)}/imports/${job}`));
    expect(await read()).toMatchObject({ id: job, state: "staged", total: 2 });
    await validate(user("editor"), job);
    expect(await read()).toMatchObject({ state: "validated", valid: 1, invalid: 1, imported: 0, failed: 0 });
    expect((await read()).file_name).toMatch(/^posts-\d+\.csv$/);
  });
});

const PLACEHOLDER = "00000000-0000-7000-8000-000000000000";
const templateFor = async (who: User, workspace: string) => {
  const answer = await send(who, "GET", `${base(workspace)}/imports/template.csv`);
  return { answer, text: new TextDecoder().decode(new Uint8Array(await answer.arrayBuffer())) };
};
const lonely = async (states: readonly string[]) => {
  const owner = await signedUser(fx, `import-lone-${++counter}`);
  const workspace = await seedWorkspace(fx, await seedOrganization(fx, owner.id));
  await addWorkspaceMember(fx, workspace, owner.id, "owner");
  const ids: string[] = [];
  for (const state of states)
    ids.push(await seedChannel(fx, workspace, state, `import-lone-${++counter}`, "fixture_oauth"));
  return { owner, workspace, ids };
};

describe("the channel id in the example row of the template", () => {
  it("is the first connected channel of the workspace for a caller who may view channels", async () => {
    const { text } = await templateFor(user("editor"), ws);
    expect(text).toContain(channel);
    expect(text).not.toContain(PLACEHOLDER);
  });

  it("is the placeholder for a caller who holds posts.view and not channels.view", async () => {
    const { text } = await templateFor(user("viewer"), ws);
    expect(text).toContain(PLACEHOLDER);
    expect(text).not.toContain(channel);
  });

  it("is the placeholder for a member of a custom role that holds posts.view and not channels.view", async () => {
    const member = await signedUser(fx, `import-custom-${++counter}`);
    await fx.admin(async (client) => {
      const role = await client.query(
        "INSERT INTO app.roles (workspace_id, key, name, permissions) VALUES ($1, $2, 'posts only', $3) RETURNING id",
        [ws, `custom_${randomUUID().replaceAll("-", "").slice(-25)}`, ["posts.view"]],
      );
      await client.query(
        "INSERT INTO app.workspace_members (workspace_id, user_id, role_id) VALUES ($1, $2, $3)",
        [ws, member.id, role.rows[0].id],
      );
    });
    const { answer, text } = await templateFor(member, ws);
    expect(answer.status).toBe(200);
    expect(text).toContain(PLACEHOLDER);
    expect(text).not.toContain(channel);
  });

  it("never names a channel of another workspace", async () => {
    const mine = await templateFor(user("foreign"), other);
    expect(mine.text).toContain(theirChannel);
    expect(mine.text).not.toContain(channel);
    expect((await templateFor(user("editor"), ws)).text).not.toContain(theirChannel);
  });

  it("is the placeholder when the workspace holds only channels that are not connected", async () => {
    const { owner, workspace, ids } = await lonely(["disabled"]);
    const { text } = await templateFor(owner, workspace);
    expect(text).toContain(PLACEHOLDER);
    expect(ids.some((id) => text.includes(id))).toBe(false);
  });

  it("skips a channel that is not connected and takes the first one that is", async () => {
    const { owner, workspace, ids } = await lonely(["disabled", "connected"]);
    const { text } = await templateFor(owner, workspace);
    expect(text).toContain(ids[1] as string);
    expect(text).not.toContain(ids[0] as string);
  });

  it.each(["editor", "viewer"])("is sent to %s with a private, no-store cache rule", async (seat) => {
    const { answer } = await templateFor(user(seat), ws);
    expect(answer.headers.get("cache-control")).toBe("private, no-store");
  });
});

describe("the template file", () => {
  it("is a downloadable CSV with a fixed name, no sniffing and a byte order mark", async () => {
    const answer = await send(user("viewer"), "GET", `${base(ws)}/imports/template.csv`);
    expect([
      answer.status,
      answer.headers.get("content-type"),
      answer.headers.get("x-content-type-options"),
      answer.headers.get("content-disposition"),
    ]).toEqual([
      200,
      "text/csv; charset=utf-8",
      "nosniff",
      "attachment; filename=\"shoutory-posts-template.csv\"; filename*=UTF-8''shoutory-posts-template.csv",
    ]);
    expect(startsWithBom(new Uint8Array(await answer.arrayBuffer()))).toBe(true);
  });
});

describe("how many uploads run at once", () => {
  it("the third in-flight upload is told to retry shortly", async () => {
    const held: { finish: () => void; answer: Promise<Response> }[] = [];
    for (const name of ["slow-1", "slow-2"]) {
      const open: ReadableStreamDefaultController<Uint8Array>[] = [];
      // With no buffer, `pull` runs only when the handler reads the body, which it does after it holds its slot.
      let reading: () => void = () => undefined;
      const started = new Promise<void>((resolve) => {
        reading = resolve;
      });
      const body = new ReadableStream<Uint8Array>(
        { start: (c) => void open.push(c), pull: () => reading() },
        { highWaterMark: 0 },
      );
      const bytes = new TextEncoder().encode(file(line({ text: name })));
      held.push({
        finish: () => {
          open[0]?.enqueue(bytes);
          open[0]?.close();
        },
        answer: Promise.resolve(
          fx.app.request(
            `${base(ws)}/imports?file_name=${name}.csv`,
            {
              method: "PUT",
              headers: {
                ...WEB,
                cookie: user("editor").cookie,
                "content-type": "text/csv",
                "content-length": String(bytes.length),
              },
              body,
              duplex: "half",
            } as RequestInit,
            { incoming: { socket: { remoteAddress: "192.0.2.200" } } },
          ),
        ),
      });
      // The next request starts only once this one holds its slot, so no request meets a slot a probe is using.
      await started;
    }
    const third = await upload(user("editor"), ws, file(line({ text: `third ${++counter}` })));
    expect([third.status, third.headers.get("retry-after") !== null]).toEqual([429, true]);
    for (const one of held) one.finish();
    expect((await Promise.all(held.map((one) => one.answer))).map((answer) => answer.status)).toEqual([
      201, 201,
    ]);
  });
});

const importedOf = async (job: string) =>
  (
    await fx.admin((client) =>
      client.query(
        `SELECT r.row_no, r.post_id, r.commit_error, p.origin,
           (SELECT count(*)::int FROM app.operations o
             JOIN app.post_variants v ON v.workspace_id = o.workspace_id AND v.id = o.variant_id
             WHERE v.post_id = r.post_id) AS operations,
           (SELECT count(*)::int FROM app.post_variants v WHERE v.post_id = r.post_id AND v.schedule_state = 'scheduled') AS scheduled
         FROM app.import_rows r LEFT JOIN app.posts p ON p.id = r.post_id
         WHERE r.job_id = $1 ORDER BY r.row_no`,
        [job],
      ),
    )
  ).rows as {
    row_no: number;
    post_id: string | null;
    commit_error: string | null;
    origin: string | null;
    operations: number;
    scheduled: number;
  }[];

describe("committing a job", () => {
  it("makes a scheduled csv post of each valid row only, creates no operation and adds the counts up", async () => {
    const job = await staged(
      user("editor"),
      ws,
      file(line({ text: "one" }), line({ local_date: "2000-01-01" }), line({ text: "three" })),
    );
    await validate(user("editor"), job);
    const done = await commit(user("editor"), job);
    expect(await dataOf(done)).toMatchObject({ state: "done", imported: 2, failed: 0 });
    expect(
      (await importedOf(job)).map((row) => [row.row_no, row.origin, row.operations, row.scheduled]),
    ).toEqual([
      [1, "csv", 0, 1],
      [2, null, 0, 0],
      [3, "csv", 0, 1],
    ]);
  });

  it("a second commit answers the same result and makes no post again", async () => {
    const job = await staged(user("editor"), ws, file(line({ text: "twice a" }), line({ text: "twice b" })));
    await validate(user("editor"), job);
    const first = await dataOf(await commit(user("editor"), job));
    const before = await importedOf(job);
    expect(await dataOf(await commit(user("editor"), job))).toEqual(first);
    expect(await importedOf(job)).toEqual(before);
  });

  it("a second commit in the other mode is refused and makes nothing", async () => {
    const job = await staged(user("editor"), ws, file(line({ text: "one mode only" })));
    await validate(user("editor"), job);
    await commit(user("editor"), job);
    const before = await importedOf(job);
    const key = { "idempotency-key": `import-other-mode-${job}` };
    const refused = await commit(user("editor"), job, key, "drafts");
    expect([refused.status, (await errorOf(refused))?.details?.reason]).toEqual([409, "mode_conflict"]);
    expect(await importedOf(job)).toEqual(before);
  });
});

describe("resuming and racing commits", () => {
  it("resumes an interrupted commit at the first row that has no post", async () => {
    const job = await staged(
      user("editor"),
      ws,
      file(line({ text: "kept" }), line({ text: "resume a" }), line({ text: "resume b" })),
    );
    await validate(user("editor"), job);
    const earlier = randomUUID();
    await fx.admin(async (client) => {
      await client.query(
        "INSERT INTO app.posts (id, workspace_id, author_kind, author_id, origin) VALUES ($1, $2, 'user', $3, 'csv')",
        [earlier, ws, user("editor").id],
      );
      await client.query("UPDATE app.import_rows SET post_id = $2 WHERE job_id = $1 AND row_no = 1", [
        job,
        earlier,
      ]);
      await client.query("UPDATE app.import_jobs SET imported_rows = 1 WHERE id = $1", [job]);
    });
    expect(await dataOf(await commit(user("editor"), job))).toMatchObject({
      state: "done",
      imported: 3,
      failed: 0,
    });
    const rows = await importedOf(job);
    expect(rows[0]?.post_id).toBe(earlier);
    expect(rows.map((row) => row.post_id !== null)).toEqual([true, true, true]);
  });
});

describe("a label and a campaign that exist", () => {
  it("are attached to the post", async () => {
    const name = `kept-${++counter}`;
    await fx.admin(async (client) => {
      await client.query("INSERT INTO app.labels (workspace_id, name, colour) VALUES ($1, $2, 'red')", [
        ws,
        name,
      ]);
      await client.query("INSERT INTO app.campaigns (workspace_id, name, colour) VALUES ($1, $2, 'green')", [
        ws,
        name,
      ]);
    });
    const job = await staged(
      user("editor"),
      ws,
      file(line({ text: "attached", labels: name.toUpperCase(), campaign: name })),
    );
    await validate(user("editor"), job);
    expect(await dataOf(await commit(user("editor"), job))).toMatchObject({ imported: 1, failed: 0 });
    const [row] = await importedOf(job);
    const attached = await fx.admin((client) =>
      client.query(
        `SELECT (SELECT count(*)::int FROM app.post_labels WHERE post_id = $1) AS labels,
           (SELECT campaign_id IS NOT NULL FROM app.posts WHERE id = $1) AS campaign`,
        [row?.post_id],
      ),
    );
    expect(attached.rows[0]).toEqual({ labels: 1, campaign: true });
  });
});

describe("the states of a job through the routes", () => {
  const STATES: [string, (job: string) => Response | Promise<Response>][] = [
    ["a commit of a job that was not validated", (job) => commit(user("editor"), job)],
    [
      "a cancel after a commit",
      async (job) => {
        await validate(user("editor"), job);
        await commit(user("editor"), job);
        return send(user("editor"), "DELETE", `${base(ws)}/imports/${job}`);
      },
    ],
    [
      "a validation after a commit",
      async (job) => {
        await validate(user("editor"), job);
        await commit(user("editor"), job);
        return validate(user("editor"), job);
      },
    ],
  ];
  it.each(STATES)("%s is refused with import_wrong_state", async (_name, act) => {
    const job = await staged(user("editor"), ws, file(line({ text: `state ${++counter}` })));
    const answered = await act(job);
    expect(await refusal(answered)).toEqual([409, "conflict", "import_wrong_state"]);
  });
});

describe("the same file, and how many jobs are open", () => {
  it("a repeated file is refused and points to the earlier job; after a cancel it uploads again", async () => {
    const text = file(line({ text: "repeat me" }));
    const first = await staged(user("editor"), ws, text);
    const again = await upload(user("editor"), ws, text);
    const error = await errorOf(again);
    expect([again.status, error?.code, error?.details]).toEqual([
      409,
      "conflict",
      { reason: "duplicate_file", job_id: first },
    ]);
    expect((await send(user("editor"), "DELETE", `${base(ws)}/imports/${first}`)).status).toBe(200);
    expect((await upload(user("editor"), ws, text)).status).toBe(201);
  });

  it("two uploads of one file at once leave one job", async () => {
    const text = file(line({ text: "at once" }));
    const answers = await Promise.all([upload(user("editor"), ws, text), upload(user("owner"), ws, text)]);
    expect(answers.map((answer) => answer.status).sort()).toEqual([201, 409]);
    expect(await jobsOf()).toBe(1);
  });

  it("jobs left untouched for more than a day no longer count toward the cap", async () => {
    for (let at = 0; at < 10; at++) await staged(user("editor"), ws, file(line({ text: `idle ${at}` })));
    expect((await upload(user("editor"), ws, file(line({ text: "idle 10" })))).status).toBe(429);
    await fx.admin((client) =>
      client.query(
        "UPDATE app.import_jobs SET updated_at = clock_timestamp() - interval '25 hours' WHERE workspace_id = $1",
        [ws],
      ),
    );
    expect((await upload(user("editor"), ws, file(line({ text: "idle 10" })))).status).toBe(201);
  });

  it("the eleventh open job is refused with 429, and a finished or cancelled job frees a place", async () => {
    const jobs: string[] = [];
    for (let at = 0; at < 10; at++)
      jobs.push(await staged(user("editor"), ws, file(line({ text: `open ${at}` }))));
    const eleventh = await upload(user("editor"), ws, file(line({ text: "open 10" })));
    expect(eleventh.status).toBe(429);
    expect(eleventh.headers.get("retry-after")).not.toBeNull();
    await validate(user("editor"), jobs[0] as string);
    await commit(user("editor"), jobs[0] as string);
    expect((await upload(user("editor"), ws, file(line({ text: "open 10" })))).status).toBe(201);
    expect((await upload(user("editor"), ws, file(line({ text: "open 11" })))).status).toBe(429);
    await send(user("editor"), "DELETE", `${base(ws)}/imports/${jobs[1]}`);
    expect((await upload(user("editor"), ws, file(line({ text: "open 11" })))).status).toBe(201);
  });
});

async function plantMedium(state: string, mime = "image/png"): Promise<string> {
  const id = randomUUID();
  const video = mime.startsWith("video/");
  await fx.admin(async (client) => {
    await client.query(
      `INSERT INTO app.media_assets (id, workspace_id, object_key, file_name, mime, width, height, byte_size, duration_ms,
         source, created_by, state, sha256)
       VALUES ($1::uuid, $2::uuid, 'ws/' || $2::text || '/' || $1::text || '/1/original', 'import.bin', $5, 400, 300, $6, $7,
         'upload', $3::uuid, $4::text, sha256(convert_to($1::text, 'UTF8')))`,
      [id, ws, user("owner").id, state, mime, video ? 1000 : null, video ? 1000 : null],
    );
    if (state === "ready") {
      await client.query(
        `INSERT INTO app.media_derivatives (workspace_id, media_id, profile, object_key, state, sha256, byte_size)
         VALUES ($1::uuid, $2::uuid, 'stripped', 'ws/' || $1::text || '/' || $2::text || '/1/stripped', 'ready',
           sha256(convert_to($2::text || 'stripped', 'UTF8')), 1000)`,
        [ws, id],
      );
    }
  });
  return id;
}

// What the server finds out beyond the shape of a row: the channel's rules, the clock and the media.
const SERVER_REASONS: [string, () => Promise<Partial<Record<string, string>>>, string][] = [
  [
    "a local time that does not exist",
    async () => ({ time_zone: "America/New_York", local_date: "2031-03-09", local_time: "02:30" }),
    "local_time_nonexistent",
  ],
  [
    "a local time that happens twice, with no fold",
    async () => ({ time_zone: "America/New_York", local_date: "2031-11-02", local_time: "01:30" }),
    "local_time_ambiguous",
  ],
  ["text over the channel's count", async () => ({ text: "x".repeat(501) }), "text_too_long"],
  ["no text and no medium", async () => ({ text: "" }), "text_or_media_required"],
  [
    "an image and a video in one post",
    async () => ({
      media_ids: [await plantMedium("ready"), await plantMedium("ready", "video/mp4")].join(";"),
    }),
    "mixed_media",
  ],
  [
    "a kind of post the channel does not take",
    async () => ({ media_ids: await plantMedium("ready", "video/mp4") }),
    "post_type_unsupported",
  ],
  [
    "a medium that is not ready",
    async () => ({ media_ids: await plantMedium("processing") }),
    "unknown_media",
  ],
];

describe("what the server finds wrong in a row", () => {
  it.each(SERVER_REASONS)("%s makes the row invalid with its reason", async (_name, cells, reason) => {
    const job = await staged(user("editor"), ws, file(line({ text: "ok", ...(await cells()) })));
    expect(await dataOf(await validate(user("editor"), job))).toMatchObject({ valid: 0, invalid: 1 });
    expect((await rowsOf(user("editor"), job, "?only=invalid"))[0]?.errors).toEqual([
      expect.objectContaining({ reason }),
    ]);
  });

  // The fixture channel takes 4 files. A file a link became counts like one written as an id.
  it.each([
    ["written as ids", false],
    ["fetched from links", true],
  ])("more files than the channel takes, %s, names the channel and its limit", async (_how, fetched) => {
    const ids = await Promise.all([1, 2, 3, 4, 5].map(() => plantMedium("ready")));
    const job = await staged(
      user("editor"),
      ws,
      file(line({ text: "ok", ...(fetched ? {} : { media_ids: ids.join(";") }) })),
    );
    if (fetched) {
      await fx.admin((client) =>
        client.query("UPDATE app.import_rows SET media = $2::uuid[] WHERE job_id = $1", [job, ids]),
      );
    }
    expect(await dataOf(await validate(user("editor"), job))).toMatchObject({ valid: 0, invalid: 1 });
    expect((await rowsOf(user("editor"), job, "?only=invalid"))[0]?.errors).toEqual([
      expect.objectContaining({
        reason: "media_too_many",
        column: "media_ids",
        channel_id: channel,
        limit: 4,
      }),
    ]);
  });

  it("a row with two channels in one cell makes one post scheduled on both", async () => {
    const second = await seedChannel(fx, ws, "connected", `import-two-${++counter}`, "fixture_oauth");
    const job = await staged(
      user("editor"),
      ws,
      file(line({ channels: `${channel};${second}`, text: "two" })),
    );
    await validate(user("editor"), job);
    expect(await dataOf(await commit(user("editor"), job))).toMatchObject({ imported: 1, failed: 0 });
    const [row] = await importedOf(job);
    expect(row?.scheduled).toBe(2);
  });
});

const SETS: [string, () => Promise<string[]>, string, number][] = [
  ["two videos", async () => [await plantClip(), await plantClip()], "media_too_many", 1],
  [
    "a GIF beside a photo",
    async () => [await plantMedium("ready", "image/gif"), await plantMedium("ready")],
    "media_too_many",
    1,
  ],
  [
    "files too heavy together",
    async () => Promise.all([1, 2, 3].map(() => plantMedium("ready"))),
    "media_too_large",
    2500,
  ],
];
const plantClip = () => plantMedium("ready", "video/mp4");

describe("a row with a set of files its channel does not take together", () => {
  let sets: string;
  beforeAll(async () => {
    sets = await seedChannel(fx, ws, "connected", "import-sets", "fixture_instance");
    const set = { videoMaxCount: 1, mediaMaxCountWithAnimation: 1, requestMaxBytes: 2500 };
    await seedLimits(fx, ws, sets, set);
  });

  it.each(SETS)("%s is invalid", async (_name, plant, reason, limit) => {
    const media_ids = (await plant()).join(";");
    const job = await staged(user("editor"), ws, file(line({ channels: sets, text: "ok", media_ids })));
    expect(await dataOf(await validate(user("editor"), job))).toMatchObject({ valid: 0, invalid: 1 });
    expect((await rowsOf(user("editor"), job, "?only=invalid"))[0]?.errors).toEqual([
      expect.objectContaining({ reason, column: "media_ids", channel_id: sets, limit }),
    ]);
  });
});

const describeMedium = (id: string, text: string) =>
  fx.admin((client) => client.query("UPDATE app.media_assets SET alt_text = $2 WHERE id = $1", [id, text]));

describe("a row with alt text longer than its channel allows", () => {
  let short: string;
  beforeAll(async () => {
    short = await seedChannel(fx, ws, "connected", "import-alt", "fixture_instance");
    await seedLimits(fx, ws, short, { altTextLength: 5 });
  });

  it.each([
    ["written in the cell", "too long", null],
    ["taken from the file for an empty cell", "", "too long"],
  ])("is invalid and says it is the alt text, %s", async (_how, cell, described) => {
    const media = await plantMedium("ready");
    if (described !== null) await describeMedium(media, described);
    const row = line({ channels: short, text: "ok", media_ids: media });
    const job = await staged(user("editor"), ws, `${HEADER},alt_text\n${row},${cell}`);
    await validate(user("editor"), job);
    expect((await rowsOf(user("editor"), job, "?only=invalid"))[0]?.errors).toEqual([
      expect.objectContaining({ reason: "media_too_long", column: "media_ids" }),
    ]);
  });

  it("is told by validate when a draft leaves it out and the file's default is past the limit", async () => {
    const media = await plantMedium("ready");
    await describeMedium(media, "too long");
    const variant = {
      channel_id: short,
      locale: null,
      post_type: "image",
      text: "ok",
      parts: [],
      settings: {},
      media: [{ media_id: media, crop: null }],
    };
    const body = JSON.stringify({ draft: { variants: [variant] } });
    const answered = await send(user("editor"), "POST", `${base(ws)}/posts/validate`, body, {
      "content-type": "application/json",
    });
    expect(await dataOf(answered)).toMatchObject({
      valid: false,
      channels: [{ issues: [expect.objectContaining({ code: "too_long", field: "media" })] }],
    });
  });

  it("fails that row alone when the file's default grows past the channel after the check", async () => {
    const media = await plantMedium("ready");
    await describeMedium(media, "door");
    const row = line({ channels: short, text: "ok", media_ids: media });
    const job = await staged(user("editor"), ws, file(row, line({ text: "other" })));
    await validate(user("editor"), job);
    await describeMedium(media, "too long");
    const done = await commit(user("editor"), job);
    expect(await dataOf(done)).toMatchObject({ state: "done", imported: 1, failed: 1 });
    expect((await rowsOf(user("editor"), job))[0]).toMatchObject({ commit_error: "media_too_long" });
  });
});

describe("the alt text of an imported row", () => {
  it.each([
    ["an empty cell takes the file's default", "", "A red door"],
    ["a filled cell wins over the default", "Its own words", "Its own words"],
  ])("%s", async (_name, cell, kept) => {
    const media = await plantMedium("ready");
    await fx.admin((client) =>
      client.query("UPDATE app.media_assets SET alt_text = 'A red door' WHERE id = $1", [media]),
    );
    const job = await staged(user("editor"), ws, `${HEADER},alt_text\n${line({ media_ids: media })},${cell}`);
    await validate(user("editor"), job);
    expect((await commit(user("editor"), job)).status).toBe(200);
    const stored = await fx.admin((client) =>
      client.query("SELECT alt_text FROM app.post_media WHERE media_id = $1", [media]),
    );
    expect(stored.rows).toEqual([{ alt_text: kept }]);
  });
});

const edit = (job: string, row: number, version: number, cells: Record<string, string>) =>
  send(user("editor"), "PATCH", `${base(ws)}/imports/${job}/rows/${row}`, JSON.stringify({ cells }), {
    "content-type": "application/json",
    "if-match": `"${version}"`,
  });

// The fixture declares `sensitive` as a boolean and `tag` as text with two allowed values.
describe("the setting columns of a file", () => {
  const settingFile = (settings: Record<string, string>) =>
    [`${HEADER},${Object.keys(settings).join(",")}`, `${line({})},${Object.values(settings).join(",")}`].join(
      "\n",
    );
  it.each<[string, Record<string, string>, unknown[]]>([
    ["a boolean written true", { "setting.sensitive": "true" }, []],
    ["setting cells left empty", { "setting.sensitive": "", "setting.tag": "" }, []],
    [
      "a value outside the allowed list",
      { "setting.tag": "z" },
      [expect.objectContaining({ reason: "settings_type", column: "setting.tag", allowed: ["x", "y"] })],
    ],
    [
      "a setting the network does not declare",
      { "setting.bogus": "on" },
      [expect.objectContaining({ reason: "settings_undeclared", column: "setting.bogus" })],
    ],
  ])("%s", async (_what, settings, errors) => {
    const job = await staged(user("editor"), ws, settingFile(settings));
    await validate(user("editor"), job);
    expect((await rowsOf(user("editor"), job))[0]).toMatchObject({ valid: errors.length === 0, errors });
  });
});

describe("the link column", () => {
  it("is counted with the text it stays at the end of", async () => {
    const sheet = (text: string, link: string) =>
      `channels,local_date,local_time,text,link\n${channel},2031-06-01,09:00,${text},${link}`;
    const [fits, over] = [
      await staged(user("editor"), ws, sheet("a".repeat(470), "https://example.test/a")),
      await staged(user("editor"), ws, sheet("a".repeat(490), "https://example.test/a-long-path")),
    ];
    await validate(user("editor"), fits);
    await validate(user("editor"), over);
    expect([
      (await rowsOf(user("editor"), fits))[0]?.errors,
      (await rowsOf(user("editor"), over))[0]?.errors,
    ]).toEqual([[], [expect.objectContaining({ column: "text" })]]);
  });
});

describe("the review edit of a row", () => {
  it("rechecks the row, bumps its version and refuses a stale version", async () => {
    const job = await staged(user("editor"), ws, file(line({ channels: randomUUID(), text: "fix me" })));
    await validate(user("editor"), job);
    const [before] = await rowsOf(user("editor"), job);
    const version = before?.version as number;
    const fixed = await edit(job, 1, version, { channels: channel });
    expect([fixed.status, await dataOf(fixed)]).toEqual([
      200,
      { row_no: 1, version: version + 1, errors: [], valid: true, slot_at: null, slot_reason: null },
    ]);
    const stale = await edit(job, 1, version, { text: "late" });
    expect([stale.status, (await errorOf(stale))?.code]).toEqual([409, "conflict"]);
    expect((await rowsOf(user("editor"), job))[0]).toMatchObject({ valid: true, version: version + 1 });
  });

  it.each<[string, Record<string, string>, string]>([
    ["a time in the past", { local_date: "2000-01-01" }, "in_the_past"],
    [
      "a time the clocks skip",
      { time_zone: "Europe/Berlin", local_date: "2031-03-30", local_time: "02:30" },
      "local_time_nonexistent",
    ],
  ])("an edit to %s is named on the time column", async (_name, cells, reason) => {
    const job = await staged(user("editor"), ws, file(line({ text: `edit ${reason}` })));
    await validate(user("editor"), job);
    const [before] = await rowsOf(user("editor"), job);
    const answer = await edit(job, 1, before?.version as number, cells);
    expect(await dataOf(answer)).toMatchObject({
      valid: false,
      errors: [expect.objectContaining({ reason, column: "local_time" })],
    });
  });
});

describe("a row with no written time", () => {
  let queue: string;
  beforeAll(async () => {
    queue = (
      await fx.admin((client) =>
        client.query<{ id: string }>(
          `WITH made AS (INSERT INTO app.queues (workspace_id, name, tz) VALUES ($1, 'import-queue', 'UTC') RETURNING id),
           linked AS (INSERT INTO app.queue_channels (workspace_id, queue_id, channel_id) SELECT $1, id, $2 FROM made),
           slots AS (INSERT INTO app.queue_slots (workspace_id, queue_id, weekday, local_time)
             SELECT $1, id, d, '09:00' FROM made, generate_series(1, 7) AS d)
           SELECT id FROM made`,
          [ws, channel],
        ),
      )
    ).rows[0]?.id as string;
  });
  const timeless = (text: string) => line({ local_date: "", local_time: "", text });

  it("takes the next free slot of the queue that holds its channel, one slot for each row", async () => {
    const job = await staged(user("editor"), ws, file(timeless("slot a"), timeless("slot b")));
    await validate(user("editor"), job);
    const proposed = (await rowsOf(user("editor"), job)).map((row) => [row.slot_queue, row.slot_at]);
    expect(proposed.map(([q]) => q)).toEqual([queue, queue]);
    expect(new Set(proposed.map(([, at]) => at)).size).toBe(2);
    expect(await dataOf(await commit(user("editor"), job))).toMatchObject({ imported: 2, failed: 0 });
    const claimed = await fx.admin((client) =>
      client.query("SELECT count(*)::int AS n FROM app.queue_slot_claims WHERE queue_id = $1", [queue]),
    );
    expect([(await importedOf(job)).map((row) => row.scheduled), claimed.rows[0].n]).toEqual([[1, 1], 2]);
  });

  it("becomes a draft when the commit is a draft import", async () => {
    const job = await staged(user("editor"), ws, file(timeless("draft one")));
    await validate(user("editor"), job);
    expect(await dataOf(await commit(user("editor"), job, undefined, "drafts"))).toMatchObject({
      imported: 1,
      failed: 0,
    });
    expect((await importedOf(job)).map((row) => [row.scheduled, row.operations])).toEqual([[0, 0]]);
  });
});

async function makeQueue(channels: string[], options: { paused?: boolean } = {}): Promise<string> {
  const made = await fx.admin((client) =>
    client.query<{ id: string }>(
      `WITH made AS (INSERT INTO app.queues (workspace_id, name, tz, paused_at)
           VALUES ($1, $3, 'UTC', CASE WHEN $4::boolean THEN now() END) RETURNING id),
         linked AS (INSERT INTO app.queue_channels (workspace_id, queue_id, channel_id)
           SELECT $1, made.id, c FROM made, unnest($2::uuid[]) AS c),
         slots AS (INSERT INTO app.queue_slots (workspace_id, queue_id, weekday, local_time)
           SELECT $1, id, d, '09:00' FROM made, generate_series(1, 7) AS d)
       SELECT id FROM made`,
      [ws, channels, `import-queue-${++counter}`, options.paused === true],
    ),
  );
  return made.rows[0]?.id as string;
}
const ownChannel = () => seedChannel(fx, ws, "connected", `import-own-${++counter}`, "fixture_oauth");
const blank = (channels: string, text = "blank") => line({ channels, local_date: "", local_time: "", text });
const jobAnswer = async (job: string) =>
  dataOf(await send(user("editor"), "GET", `${base(ws)}/imports/${job}`));

const dropQueues = () =>
  fx.admin((client) =>
    client.query("DELETE FROM app.queues WHERE workspace_id = $1 AND name LIKE 'import-queue-%'", [ws]),
  );
const NO_SINGLE_QUEUE: [string, () => Promise<string>, string][] = [
  [
    "two queues hold its channel",
    async () => {
      const one = await ownChannel();
      await makeQueue([one]);
      await makeQueue([one]);
      return one;
    },
    "queue_choice_required",
  ],
  [
    "only a paused queue holds its channel",
    async () => {
      const one = await ownChannel();
      await makeQueue([one], { paused: true });
      return one;
    },
    "queue_choice_required",
  ],
  ["no queue holds its channel", ownChannel, "set_a_schedule_or_write_the_date"],
];

describe("a row with no written time and no single queue to take a slot from", () => {
  afterEach(dropQueues);

  it.each(NO_SINGLE_QUEUE)(
    "%s: the row keeps that reason, stays valid for drafts and fails a scheduled commit with it",
    async (_name, setup, reason) => {
      const one = await setup();
      const job = await staged(user("editor"), ws, file(blank(one, "only text")));
      await validate(user("editor"), job);
      expect((await rowsOf(user("editor"), job))[0]).toMatchObject({
        valid: true,
        errors: [],
        slot_queue: null,
        slot_reason: reason,
      });
      expect(await jobAnswer(job)).toMatchObject({ valid: 1, schedulable: 0 });
      expect(await dataOf(await commit(user("editor"), job))).toMatchObject({ imported: 0, failed: 1 });
      expect((await importedOf(job))[0]?.commit_error).toBe(reason);
      const claims = await fx.admin((client) =>
        client.query(
          "SELECT count(*)::int AS n FROM app.queue_slot_claims WHERE queue_id IN (SELECT queue_id FROM app.queue_channels WHERE channel_id = $1)",
          [one],
        ),
      );
      expect(claims.rows[0].n).toBe(0);
    },
  );

  it("imports such a row as a draft", async () => {
    const job = await staged(user("editor"), ws, file(blank(await ownChannel(), "draft only")));
    await validate(user("editor"), job);
    expect(await dataOf(await commit(user("editor"), job, undefined, "drafts"))).toMatchObject({
      imported: 1,
      failed: 0,
    });
  });
});

describe("a cancel while the links are fetching", () => {
  it("keeps the media already registered and answers how many", async () => {
    const job = await staged(user("editor"), ws, file(line({ text: "cancel while fetching" })));
    expect((await send(user("editor"), "POST", `${base(ws)}/imports/${job}/validate`)).status).toBe(200);
    expect((await jobAnswer(job)).state).toBe("fetching");
    const medium = await plantMedium("ready");
    await fx.admin((client) =>
      client.query(
        "INSERT INTO app.import_media (workspace_id, job_id, url_sha256, media_id) VALUES ($1, $2, sha256('cancel-link'::bytea), $3)",
        [ws, job, medium],
      ),
    );
    const cancelled = await send(user("editor"), "DELETE", `${base(ws)}/imports/${job}`);
    expect([cancelled.status, await dataOf(cancelled)]).toEqual([
      200,
      { id: job, state: "cancelled", kept_media: 1 },
    ]);
    const left = await fx.admin((client) =>
      client.query(
        "SELECT (SELECT count(*)::int FROM app.import_jobs WHERE id = $2) AS jobs, (SELECT count(*)::int FROM app.media_assets WHERE id = $1) AS media",
        [medium, job],
      ),
    );
    expect(left.rows[0]).toEqual({ jobs: 0, media: 1 });
  });
});

describe("a medium a link became while the job validates", () => {
  const withMedium = async (state: string) => {
    const medium = await plantMedium(state);
    const job = await staged(user("editor"), ws, file(line({ text: `medium ${state}` })));
    await fx.admin((client) =>
      client.query("UPDATE app.import_rows SET media = ARRAY[$2::uuid] WHERE job_id = $1", [job, medium]),
    );
    expect((await send(user("editor"), "POST", `${base(ws)}/imports/${job}/validate`)).status).toBe(200);
    return { job, medium };
  };

  it("holds its row until the medium is ready, then checks the row with it", async () => {
    const { job, medium } = await withMedium("processing");
    // The step reads the clock twice before its first look at the medium; the third reading follows a look that found
    // the medium still processing, so the medium becomes ready only after the row was held once. The derivative comes
    // first and the state last, in one transaction, the order the media pipeline keeps.
    let reads = 0;
    let readied: Promise<unknown> | undefined;
    const now = () => {
      reads += 1;
      if (reads === 3) {
        readied = fx.admin(async (client) => {
          await client.query("BEGIN");
          await client.query(
            `INSERT INTO app.media_derivatives (workspace_id, media_id, profile, object_key, state, sha256, byte_size)
             VALUES ($1::uuid, $2::uuid, 'stripped', 'ws/' || $1::text || '/' || $2::text || '/1/stripped', 'ready',
               sha256(convert_to($2::text || 'stripped', 'UTF8')), 1000)`,
            [ws, medium],
          );
          await client.query("UPDATE app.media_assets SET state = 'ready' WHERE id = $1", [medium]);
          await client.query("COMMIT");
        });
      }
      return new Date();
    };
    await drainImport(fx, { providers, now }, job);
    expect(readied).toBeDefined();
    await readied;
    expect((await rowsOf(user("editor"), job))[0]).toMatchObject({ valid: true, errors: [] });
  });

  it("gives a row whose medium was rejected a reason", async () => {
    const { job } = await withMedium("rejected");
    await drainImport(fx, { providers }, job);
    expect((await rowsOf(user("editor"), job))[0]).toMatchObject({
      valid: false,
      errors: [expect.objectContaining({ column: "media_ids" })],
    });
  });
});

describe("the review edit and the links of a row", () => {
  it("cannot change the link column once the job was validated, and a row's own links pass unchanged", async () => {
    const link = "https://example.test/a.png";
    const job = await staged(
      user("editor"),
      ws,
      `channels,local_date,local_time,text,media_urls\n${channel},2031-06-01,09:00,linked,${link}`,
    );
    await fx.admin((client) =>
      client.query("UPDATE app.import_jobs SET state = 'validated' WHERE id = $1 AND workspace_id = $2", [
        job,
        ws,
      ]),
    );
    const refused = await edit(job, 1, 1, { media_urls: "https://example.test/other.png" });
    expect([refused.status, (await errorOf(refused))?.details]).toEqual([
      422,
      expect.objectContaining({ reason: "media_urls_locked" }),
    ]);
    expect((await edit(job, 1, 1, { media_urls: link, text: "same link" })).status).toBe(200);
  });
});

describe("attaching a library medium in the review edit", () => {
  it("stores the media the row now names, and refuses another workspace's medium with the unknown-media reason", async () => {
    const job = await staged(user("editor"), ws, file(line({ text: "attach" })));
    await validate(user("editor"), job);
    const [before] = await rowsOf(user("editor"), job);
    const medium = await plantMedium("ready");
    const attached = await edit(job, 1, before?.version as number, { media_ids: medium });
    expect(attached.status).toBe(200);
    const [after] = await rowsOf(user("editor"), job);
    expect(after).toMatchObject({ valid: true, raw: expect.objectContaining({ media_ids: medium }) });
    const foreign = randomUUID();
    await fx.admin((client) =>
      client.query(
        `INSERT INTO app.media_assets (id, workspace_id, object_key, file_name, source, created_by, state, sha256)
         VALUES ($1::uuid, $2::uuid, 'ws/' || $2::text || '/' || $1::text || '/1/original', 'theirs.png', 'upload',
           $3::uuid, 'ready', sha256(convert_to($1::text, 'UTF8')))`,
        [foreign, other, user("foreign").id],
      ),
    );
    const refused = await edit(job, 1, after?.version as number, { media_ids: `${medium};${foreign}` });
    expect([refused.status, (await errorOf(refused))?.details]).toEqual([
      422,
      expect.objectContaining({ reason: "unknown_media" }),
    ]);
    expect((await rowsOf(user("editor"), job))[0]).toMatchObject({ version: after?.version });
  });
});

describe("the review edit of a row with no single queue to take a slot from", () => {
  it("writing a date makes it schedulable, and clearing the date gives the slot reason again", async () => {
    const lonely = await ownChannel();
    const job = await staged(user("editor"), ws, file(blank(lonely, "edit me")));
    await validate(user("editor"), job);
    const [before] = await rowsOf(user("editor"), job);
    const written = await edit(job, 1, before?.version as number, {
      local_date: "2031-06-01",
      local_time: "09:00",
    });
    expect(await dataOf(written)).toMatchObject({ valid: true });
    expect((await rowsOf(user("editor"), job))[0]).toMatchObject({ slot_reason: null });
    expect(await jobAnswer(job)).toMatchObject({ valid: 1, schedulable: 1 });
    const cleared = await edit(job, 1, (before?.version as number) + 1, { local_date: "", local_time: "" });
    expect(await dataOf(cleared)).toMatchObject({
      valid: true,
      slot_at: null,
      slot_reason: "set_a_schedule_or_write_the_date",
    });
    expect((await rowsOf(user("editor"), job))[0]).toMatchObject({
      slot_reason: "set_a_schedule_or_write_the_date",
    });
  });
});

// The posts these jobs make keep their queues, which hold only the channel of the test that made them.
describe("the slots of a file against the queue", () => {
  it("a slot taken between review and commit falls to the next free one, stored and shown on the row", async () => {
    const one = await ownChannel();
    await makeQueue([one]);
    const [first, second] = [
      await staged(user("editor"), ws, file(blank(one, "first job"))),
      await staged(user("editor"), ws, file(blank(one, "second job"))),
    ];
    await validate(user("editor"), first);
    await validate(user("editor"), second);
    const proposed = (await rowsOf(user("editor"), first))[0]?.slot_at;
    expect((await rowsOf(user("editor"), second))[0]?.slot_at).toBe(proposed);
    await commit(user("editor"), second, { "idempotency-key": "slot-second" });
    await commit(user("editor"), first, { "idempotency-key": "slot-first" });
    const shown = (await rowsOf(user("editor"), first))[0]?.slot_at as string;
    const post = await fx.admin((client) =>
      client.query<{ at: string }>(
        `SELECT p.queue_slot_at::text AS at FROM app.import_rows r JOIN app.posts p ON p.id = r.post_id
         WHERE r.job_id = $1`,
        [first],
      ),
    );
    expect(Date.parse(shown)).toBeGreaterThan(Date.parse(proposed as string));
    expect(Date.parse(post.rows[0]?.at as string)).toBe(Date.parse(shown));
  });
});

describe("the slots a review edit proposes", () => {
  it("are never ones the other rows of the file already hold", async () => {
    const one = await ownChannel();
    await makeQueue([one]);
    const job = await staged(user("editor"), ws, file(blank(one, "held one"), blank(one, "held two")));
    await validate(user("editor"), job);
    const [first, second] = await rowsOf(user("editor"), job);
    expect(first?.slot_at).not.toBe(second?.slot_at);
    const edited = await edit(job, 2, second?.version as number, { text: "held two, edited" });
    const instant = (value: unknown) => Date.parse(value as string);
    expect(instant((await dataOf(edited)).slot_at)).toBe(instant(second?.slot_at));
    const again = await edit(job, 1, first?.version as number, { text: "held one, edited" });
    expect(instant((await dataOf(again)).slot_at)).toBe(instant(first?.slot_at));
  });
});

describe("the slots of 500 rows", () => {
  it("gives each of 500 rows its own slot up to the horizon, then no_free_slot", async () => {
    const one = await ownChannel();
    await makeQueue([one]);
    const job = await staged(
      user("editor"),
      ws,
      file(...Array.from({ length: 500 }, (_, at) => blank(one, `bulk ${at}`))),
    );
    await validate(user("editor"), job);
    const all: Record<string, unknown>[] = [];
    for (let cursor = 0; cursor < 500; cursor += 100) {
      all.push(...(await rowsOf(user("editor"), job, `?limit=100&cursor=${cursor}`)));
    }
    const slotted = all.filter((row) => row.slot_at !== null);
    expect(new Set(slotted.map((row) => row.slot_at)).size).toBe(slotted.length);
    expect(slotted.length).toBeGreaterThan(300);
    expect(slotted.length).toBeLessThan(500);
    expect(all.filter((row) => row.slot_at === null).every((row) => row.slot_reason === "no_free_slot")).toBe(
      true,
    );
    expect(all).toHaveLength(500);
  });
});

// A workspace of its own for each row of the tables below, so that a file holds only what the row put there.
interface Space {
  id: string;
  channels: [string, string];
}
async function newSpace(): Promise<Space> {
  const founder = await signedUser(fx, `export-${++counter}`);
  const id = await seedWorkspace(fx, await seedOrganization(fx, founder.id));
  for (const seat of ["owner", "editor", "viewer"]) await addWorkspaceMember(fx, id, user(seat).id, seat);
  const channel = () => seedChannel(fx, id, "connected", `export-c${++counter}`, "fixture_oauth");
  return { id, channels: [await channel(), await channel()] };
}
const csvPath = (space: string, query = "") => `${base(space)}/posts-csv${query}`;
const exported = async (space: string, query = "") => {
  const answer = await send(user("viewer"), "GET", csvPath(space, query));
  expect(answer.status).toBe(200);
  expect(answer.headers.get("content-type")).toContain("text/csv");
  return new Uint8Array(await answer.arrayBuffer());
};
const cellsOf = (bytes: Uint8Array) => {
  const parsed = parseImportFile(bytes);
  if (!parsed.ok) throw new Error(`the export does not read back: ${parsed.reason}`);
  return parsed.rows.map((row) => row.cells);
};
const sorted = (rows: unknown[]) => rows.map((row) => JSON.stringify(row)).sort();

async function imported(space: Space, text: string | Uint8Array, mode: "schedule" | "drafts") {
  const body = typeof text === "string" ? text : new TextDecoder("utf-8", { ignoreBOM: true }).decode(text);
  const made = await upload(user("editor"), space.id, body);
  expect(made.status).toBe(201);
  const job = (await dataOf(made)).id as string;
  const step = async (name: string, sent?: string) => {
    await send(user("editor"), "POST", `${base(space.id)}/imports/${job}/${name}`, sent, {
      "content-type": "application/json",
      "idempotency-key": `${name}-${job}`,
    });
    await drainImport(fx, { providers }, job);
  };
  await step("validate");
  await step("commit", JSON.stringify({ mode }));
  return dataOf(await send(user("editor"), "GET", `${base(space.id)}/imports/${job}`));
}
const variantsOf = (channels: string[], text: string, parts: object[]) =>
  channels.map((channel_id) => ({
    channel_id,
    locale: null,
    post_type: "text",
    text,
    parts,
    settings: {},
    media: [],
  }));
const written = (space: Space, text: string, parts: object[] = [], channels = [space.channels[0]]) =>
  send(
    user("editor"),
    "POST",
    `${base(space.id)}/posts`,
    JSON.stringify({ draft: { variants: variantsOf(channels, text, parts) } }),
    { "content-type": "application/json", "idempotency-key": `post-${++counter}` },
  );

describe("what an import says it did", () => {
  it.each([
    ["with no approval policy", false, { scheduled: 2, waiting: 0 }],
    ["under an approval policy", true, { scheduled: 0, waiting: 2 }],
  ])("counts what it scheduled and what waits apart, %s", async (_when, policy, counts) => {
    const space = await newSpace();
    if (policy)
      await fx.admin(async (client) => {
        await plantPolicy(client, space.id, user("owner").id);
        await client.query(
          "UPDATE app.workspace_members SET needs_approval = true WHERE workspace_id = $1 AND user_id = $2",
          [space.id, user("editor").id],
        );
      });
    const channels = space.channels[0];
    const done = await imported(
      space,
      file(line({ channels, text: "first" }), line({ channels, text: "second" })),
      "schedule",
    );
    expect(done).toMatchObject({ imported: 2, ...counts });
  });
});

describe("a row that repeats another of the file", () => {
  it("is warned about, and kept", async () => {
    const space = await newSpace();
    const channels = space.channels[0];
    const same = { channels, text: "twice" };
    const job = (
      await dataOf(
        await upload(
          user("editor"),
          space.id,
          file(
            line(same),
            line({ channels, text: "once" }),
            line(same),
            line({ ...same, local_time: "10:00" }),
          ),
        ),
      )
    ).id as string;
    await send(user("editor"), "POST", `${base(space.id)}/imports/${job}/validate`);
    await drainImport(fx, { providers }, job);
    const answer = await send(user("editor"), "GET", `${base(space.id)}/imports/${job}/rows`);
    const { items } = ((await answer.json()) as { data: { items: Record<string, unknown>[] } }).data;
    expect(items.map((row) => [row.valid, row.repeats_row])).toEqual([
      [true, null],
      [true, null],
      [true, 1],
      [true, null],
    ]);
  });

  it("takes a row whose channels are written in another order as the same row", async () => {
    const space = await newSpace();
    const [first, second] = space.channels;
    const made = await upload(
      user("editor"),
      space.id,
      file(
        line({ channels: `${first};${second}`, text: "both" }),
        line({ channels: `${second};${first.toUpperCase()}`, text: "both" }),
      ),
    );
    const job = (await dataOf(made)).id as string;
    const answer = await send(user("editor"), "GET", `${base(space.id)}/imports/${job}/rows`);
    const { items } = ((await answer.json()) as { data: { items: Record<string, unknown>[] } }).data;
    expect(items.map((row) => row.repeats_row)).toEqual([null, 1]);
  });
});

describe("the posts of a filter as a file the import takes back", () => {
  it.each([
    ["draft", "drafts", { local_date: "", local_time: "" }],
    ["scheduled", "schedule", { local_date: "2031-06-01", local_time: "09:00" }],
  ] as const)("imports its own %s posts as the same posts again", async (status, mode, time) => {
    const space = await newSpace();
    const channels = space.channels.join(";");
    await imported(
      space,
      file(line({ channels, text: `one ${status}`, ...time }), line({ channels, text: "two", ...time })),
      mode,
    );
    const first = await exported(space.id, `?status=${status}`);
    expect(cellsOf(first).map((cells) => [cells.text, cells.local_date, cells.local_time])).toEqual(
      expect.arrayContaining([
        [`one ${status}`, time.local_date, time.local_time],
        ["two", time.local_date, time.local_time],
      ]),
    );
    expect(cellsOf(first)).toHaveLength(2);
    expect(await imported(space, first, mode)).toMatchObject({ imported: 2, failed: 0 });
    expect(sorted(cellsOf(await exported(space.id, `?status=${status}`)))).toEqual(
      sorted([...cellsOf(first), ...cellsOf(first)]),
    );
  });

  it.each([
    ["an equals sign", "=1+1"],
    ["a plus", "+1"],
    ["a minus", "-1"],
    ["an at sign", "@handle"],
    ["a tab", "\tindented"],
    ["a quote", "'quoted"],
    ["a quote before a formula sign", "'=kept"],
  ])("gives back a text that starts with %s as it was", async (_what, text) => {
    const space = await newSpace();
    expect((await written(space, text)).status).toBe(201);
    expect(cellsOf(await exported(space.id)).map((cells) => cells.text)).toEqual([text]);
  });
});

const FULL = [...COLUMNS, "setting.tag"];
const fileOf = (cells: Record<string, string>) => writeCsv(FULL, [FULL.map((name) => cells[name] ?? "")]);

// A label, a campaign and a ready picture of the workspace's own, for a row that fills every column one post can.
async function filled(space: Space): Promise<string> {
  const media = randomUUID();
  await fx.admin(async (client) => {
    await client.query("INSERT INTO app.labels (workspace_id, name, colour) VALUES ($1, 'Spring', 'blue')", [
      space.id,
    ]);
    await client.query(
      "INSERT INTO app.campaigns (workspace_id, name, colour) VALUES ($1, 'Launch', 'blue')",
      [space.id],
    );
    await client.query(
      `INSERT INTO app.media_assets (id, workspace_id, object_key, file_name, mime, width, height, byte_size, source,
         created_by, state, sha256)
       VALUES ($1::uuid, $2::uuid, 'ws/' || $2::text || '/' || $1::text || '/1/original', 'door.png', 'image/png', 400,
         300, 1000, 'upload', $3, 'ready', sha256(convert_to($1::text, 'UTF8')))`,
      [media, space.id, user("owner").id],
    );
    await client.query(
      `INSERT INTO app.media_derivatives (workspace_id, media_id, profile, object_key, state, sha256, byte_size)
       VALUES ($1::uuid, $2::uuid, 'stripped', 'ws/' || $1::text || '/' || $2::text || '/1/stripped', 'ready',
         sha256(convert_to($2::text, 'UTF8')), 1000)`,
      [space.id, media],
    );
  });
  return media;
}

describe("a row with every column filled that one post can fill", () => {
  it("comes back as it was", async () => {
    const space = await newSpace();
    const media = await filled(space);
    const cells = {
      channels: space.channels[0],
      local_date: "2031-06-01",
      local_time: "09:00",
      text: "everything",
      time_zone: "Asia/Tokyo",
      media_ids: media,
      labels: "Spring",
      campaign: "Launch",
      link: "https://example.org/page",
      title: "A title",
      alt_text: "A red door",
      first_comment: "A first comment",
      "setting.tag": "y",
    };
    expect(await imported(space, fileOf(cells), "schedule")).toMatchObject({ imported: 1 });
    const first = await exported(space.id);
    // The import puts a link at the end of the text, where it stays.
    expect(cellsOf(first)).toEqual([
      expect.objectContaining({ ...cells, text: "everything\nhttps://example.org/page", link: "" }),
    ]);
    expect(await imported(space, first, "schedule")).toMatchObject({ imported: 1, failed: 0 });
    expect(cellsOf(await exported(space.id))).toEqual([...cellsOf(first), ...cellsOf(first)]);
  });
});

describe("a sent post in the file", () => {
  it.each([
    [
      "at the time it was given",
      false,
      { local_date: "2020-01-02", local_time: "10:00", time_zone: "Asia/Tokyo" },
    ],
    ["at once", true, { local_date: "2020-01-02", local_time: "01:30", time_zone: "UTC" }],
  ])("that went out %s carries that time, and importing it sends nothing", async (_how, atOnce, time) => {
    const space = await newSpace();
    expect((await written(space, "sent")).status).toBe(201);
    await fx.admin(async (client) => {
      await client.query("BEGIN");
      await client.query("SET LOCAL session_replication_role = replica");
      await client.query(
        `UPDATE app.post_variants SET schedule_state = 'settled', presence = 'present', publish_now = $2,
           local_due = '2020-01-02 10:00', due_tz = 'Asia/Tokyo', due_at = '2020-01-02T01:00:00Z',
           published_at = '2020-01-02T01:30:00Z' WHERE workspace_id = $1`,
        [space.id, atOnce],
      );
      await client.query("UPDATE app.posts SET status = 'published' WHERE workspace_id = $1", [space.id]);
      await client.query("COMMIT");
    });
    const bytes = await exported(space.id);
    expect(cellsOf(bytes)).toEqual([expect.objectContaining(time)]);
    expect(await imported(space, bytes, "schedule")).toMatchObject({ imported: 0, valid: 0, invalid: 1 });
  });
});

describe("what the file of a filter holds", () => {
  it("writes one row for each distinct text of a post, and says what the columns do not hold", async () => {
    const space = await newSpace();
    const [first, second] = space.channels;
    await written(space, "shared", [], [first, second]);
    await written(space, "threaded", [{ kind: "thread_reply", text: "the second post" }]);
    const bytes = await exported(space.id);
    expect(sorted(cellsOf(bytes).map((cells) => [cells.text, cells.channels.split(";").length]))).toEqual(
      sorted([
        ["shared", 2],
        ["threaded", 1],
      ]),
    );
    const lines = new TextDecoder().decode(bytes).trim().split("\r\n");
    expect(lines[0]?.endsWith(",errors")).toBe(true);
    expect(lines.find((one) => one.includes("threaded"))?.endsWith(",")).toBe(false);
    expect(lines.find((one) => one.includes("shared"))?.endsWith(",")).toBe(true);
  });

  it("writes a row for each of two channels that carry different texts of one post", async () => {
    const space = await newSpace();
    const [first, second] = space.channels;
    const variants = [
      ...variantsOf([first], "for the first", []),
      ...variantsOf([second], "for the second", []),
    ];
    const made = await send(
      user("editor"),
      "POST",
      `${base(space.id)}/posts`,
      JSON.stringify({ draft: { variants } }),
      {
        "content-type": "application/json",
        "idempotency-key": `post-${++counter}`,
      },
    );
    expect(made.status).toBe(201);
    expect(sorted(cellsOf(await exported(space.id)).map((cells) => [cells.text, cells.channels]))).toEqual(
      sorted([
        ["for the first", first],
        ["for the second", second],
      ]),
    );
  });
});

describe("the words of the errors column", () => {
  const textOf = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

  it.each([
    ["", "Not here: the later posts of the thread"],
    ["?language=en", "Not here: the later posts of the thread"],
    ["?language=ar", "غير موجود هنا: بقية منشورات السلسلة"],
  ])("come in the language asked (%s)", async (query, words) => {
    const space = await newSpace();
    await written(space, "threaded", [{ kind: "thread_reply", text: "the second post" }]);
    expect(textOf(await exported(space.id, query))).toContain(words);
  });

  it.each([
    ["", "Not here: the AI mark"],
    ["?language=ar", "غير موجود هنا: علامة الذكاء الاصطناعي"],
  ])("name the AI mark, which does not part two channels of one text (%s)", async (query, words) => {
    const space = await newSpace();
    await written(space, "helped", [], [...space.channels]);
    await fx.admin((client) =>
      client.query(
        `UPDATE app.post_versions SET snapshot = jsonb_set(snapshot, '{draft,variants,0,ai_assisted}',
           '{"level": "some", "generation_ids": []}') WHERE workspace_id = $1`,
        [space.id],
      ),
    );
    const bytes = await exported(space.id, query);
    expect(cellsOf(bytes)).toHaveLength(1);
    expect(textOf(bytes)).toContain(words);
  });

  it("say that the import will refuse a row too long for it, which is written whole", async () => {
    const space = await newSpace();
    const long = "x".repeat(IMPORT_LIMITS.recordChars + 10);
    await written(space, "short");
    await written(space, long);
    const bytes = await exported(space.id);
    const lines = textOf(bytes).trim().split("\r\n");
    expect(lines.find((one) => one.includes(long))).toContain("import will refuse this row for its length");
    expect(lines.find((one) => one.includes("short,"))?.endsWith(",")).toBe(true);
    expect(parseImportFile(bytes).ok).toBe(false);
  });
});

describe("what a spreadsheet would read as a formula", () => {
  it("is in no cell of the file, a label's name included", async () => {
    const space = await newSpace();
    for (const text of ["=1+1", "+1", "-1", "@handle", "\tindented", "\rreturned"])
      await written(space, text);
    await fx.admin(async (client) => {
      const label = await client.query(
        "INSERT INTO app.labels (workspace_id, name, colour) VALUES ($1, '=cmd', 'blue') RETURNING id",
        [space.id],
      );
      await client.query(
        "INSERT INTO app.post_labels (workspace_id, post_id, label_id) SELECT workspace_id, id, $2 FROM app.posts WHERE workspace_id = $1",
        [space.id, label.rows[0].id],
      );
    });
    const bytes = await exported(space.id);
    // Lines end with both characters, so a return inside a quoted cell stays in its line.
    const lines = new TextDecoder().decode(bytes).split("\r\n");
    expect(lines.filter((one) => /(^|,)"?[=+\-@\t\r]/.test(one))).toEqual([]);
    expect(cellsOf(bytes).map((cells) => cells.labels)).toEqual(Array(6).fill("=cmd"));
  });
});

describe("whose posts the file holds, and how many", () => {
  it("never holds another workspace's posts, and answers not_found to its member", async () => {
    const [mine, theirs] = [await newSpace(), await newSpace()];
    await written(mine, "mine");
    await written(theirs, "theirs");
    expect(cellsOf(await exported(mine.id)).map((cells) => cells.text)).toEqual(["mine"]);
    expect((await send(user("foreign"), "GET", csvPath(mine.id))).status).toBe(404);
  });

  it("writes 500 rows and refuses 501, asking for shorter dates", async () => {
    const space = await newSpace();
    const rows = Array.from({ length: 500 }, (_, at) =>
      line({ channels: space.channels[0], local_date: "", local_time: "", text: `bulk ${at}` }),
    );
    expect(await imported(space, file(...rows), "drafts")).toMatchObject({ imported: 500 });
    expect(cellsOf(await exported(space.id))).toHaveLength(500);
    await written(space, "one too many");
    const refused = await send(user("viewer"), "GET", csvPath(space.id));
    expect([refused.status, (await errorOf(refused))?.details?.reason]).toEqual([422, "export_too_large"]);
  }, 120_000);
});
