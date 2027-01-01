import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type Api,
  byText,
  callsTo,
  click,
  closeApp,
  confirmPassword,
  DATABASE,
  json,
  MONITORING,
  needsPassword,
  openAdmin,
  refusal,
  SERVER,
  settle,
} from "../../test/support/app";
import { typeInto } from "../../test/support/composer-api";

afterEach(closeApp);

const PATH = "/admin/monitoring";
type Answer = typeof MONITORING;

// A change to the answer is only bytes to the page, which parses them: a figure may be null where the fixture's is not.
type Change = Partial<Record<keyof Answer, unknown>>;
const answering = (change: Change = {}): Api => ({
  adminMonitoring: () => json({ data: { ...MONITORING, ...change } }),
});
const open = (change: Change = {}) => openAdmin(PATH, answering(change));
const part = (host: ParentNode, name: string) =>
  host.querySelector(`[data-testid="monitoring-${name}"]`)?.textContent ?? "";
const causesOf = (list: Answer["causes"]["list"]) => ({ causes: { ...MONITORING.causes, list } });
const servers = (...list: object[]) => ({ copies: { ...MONITORING.copies, list } });
const advance = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
const clock = () => vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });

describe("a quiet install", () => {
  it("is read from what needs the operator down to the databases", async () => {
    const { host } = await open();
    expect(host.querySelector("h1")?.textContent).toBe("Monitoring");
    const blocks = [...host.querySelectorAll('main [data-testid^="monitoring-"]')].map((block) =>
      block.getAttribute("data-testid")?.replace("monitoring-", ""),
    );
    const order = ["causes", "servers", "requests", "publishing", "queue", "work", "databases", "grow"];
    expect(blocks).toEqual(order);
    expect(part(host, "causes")).toMatch(/nothing needs you/i);
    expect(host.querySelectorAll('[data-testid="monitoring-servers"] tbody tr')).toHaveLength(1);
    expect(host.querySelector("main")?.textContent).not.toMatch(/organization|client|healthy/i);
  });

  it("claims nothing before the answer", async () => {
    const { host } = await openAdmin(PATH, { adminMonitoring: () => new Promise<Response>(() => undefined) });
    expect(host.querySelector("main")?.textContent).not.toMatch(/nothing needs you|healthy|not available/i);
  });
});

const growing = (change: Partial<Answer["grow"]>) => ({ grow: { ...MONITORING.grow, ...change } });
const stepOn = (host: ParentNode, name: string) =>
  host.querySelector<HTMLElement>(`[data-testid="grow-${name}"]`);
const without = (step: string, change: Partial<Answer["grow"]["steps"][number]>) =>
  MONITORING.grow.steps.map((held) => (held.step === step ? { ...held, ...change } : held));

describe("growing", () => {
  afterEach(() => {
    Reflect.deleteProperty(navigator, "clipboard");
  });

  it("shows a step's lines left to right with where they go, copies them and runs nothing", async () => {
    const writes: string[] = [];
    const writeText = async (text: string) => void writes.push(text);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const { host, stub } = await open();
    const worker = stepOn(host, "worker");
    expect(worker?.querySelector('pre[dir="ltr"]')?.textContent).toBe("SHOUTORY_WORKERS=1");
    expect(worker?.textContent).toMatch(/docker\/\.env/);
    expect(worker?.textContent).toMatch(/docker compose up -d/);
    expect(worker?.textContent).toMatch(/does not stop the service/i);
    const buttons = [...(worker?.querySelectorAll("button") ?? [])].map((button) => button.textContent);
    expect(buttons).toEqual(["Copy"]);
    await click(byText(host, '[data-testid="grow-worker"] button', "Copy"));
    await settle();
    expect(writes).toEqual(["SHOUTORY_WORKERS=1"]);
    expect(worker?.textContent).toMatch(/copied/i);
    expect(stub.mock.calls.filter(([, init]) => (init?.method ?? "GET") !== "GET")).toEqual([]);
  });

  it("says why a step is not safe and gives no line", async () => {
    const steps = without("worker", { env: null, blocked: "no_room" });
    const { host } = await open(growing({ steps, connections: { needed: 54, free: 22 } }));
    const worker = stepOn(host, "worker");
    expect(worker?.textContent).toMatch(/needs 54 free database connections.*22/i);
    expect(worker?.querySelector("pre, button")).toBeNull();
  });

  it("says in words how to add a worker where one runs, with no number to copy", async () => {
    const steps = without("worker", { now: 2, env: null });
    const { host } = await open(growing({ steps }));
    const worker = stepOn(host, "worker");
    expect(worker?.textContent).toMatch(/raise SHOUTORY_WORKERS in this machine's \.env by one/i);
    expect(worker?.querySelector("pre")?.textContent).toBe("docker compose up -d");
  });
});

describe("what a step of growing says around its lines", () => {
  it("shows each step's present value, and for S3 the guide's section and no line", async () => {
    const { host } = await open();
    expect(stepOn(host, "machine")?.textContent).toMatch(/server-one.*0\.25 of 4.*512 MB of 2 GB/i);
    expect(stepOn(host, "database")?.textContent).toMatch(/18\.1.*50 MB/);
    const s3 = stepOn(host, "s3");
    expect(s3?.textContent).toMatch(/files are on this disk/i);
    expect(s3?.querySelector("a")?.getAttribute("href")).toMatch(/scaling\.md#files-on-s3$/);
    expect(s3?.querySelector("pre")).toBeNull();
    const connections = stepOn(host, "connections")?.textContent;
    expect(connections).toMatch(/only the database that this compose file runs/i);
  });

  it("without the compose file says so, and names what is needed with no command", async () => {
    const steps = MONITORING.grow.steps.map((step) => ({ ...step, env: null }));
    const { host } = await open(growing({ compose: false, steps }));
    expect(part(host, "grow")).toMatch(/not run by the shipped compose file/i);
    expect(part(host, "grow")).not.toMatch(/docker compose up|SHOUTORY_/);
    expect(stepOn(host, "worker")?.textContent).toMatch(/one more copy with the role worker/i);
  });
});

describe("the tight spot", () => {
  it.each([
    ["none", /nothing needs growing/i, null],
    ["connections", /close to its connection limit/i, "connections"],
    ["memory", /short of memory/i, "machine"],
    ["storage", /disk space is low/i, "s3"],
    ["worker_busy", /workers are busy/i, "worker"],
    ["waiting_elsewhere", /more workers will not help/i, null],
    ["jobs_late", /not known yet/i, null],
    ["web_busy", /answers are slow/i, "web"],
    ["unknown", /could not be checked/i, null],
  ])("names the tight spot %s and marks its step", async (tight, sentence, marked) => {
    const { host } = await open(growing({ tight }));
    expect(part(host, "grow")).toMatch(sentence);
    const suggested = [...host.querySelectorAll('[data-suggested="true"]')].map((step) =>
      step.getAttribute("data-testid")?.replace("grow-", ""),
    );
    expect(suggested).toEqual(marked === null ? [] : [marked]);
  });
});

const CAUSES: [string, object, RegExp, RegExp][] = [
  ["restored_copy", {}, /restored copy/i, /finish the restore/i],
  [
    "ledger_unreadable",
    {},
    /restore records cannot be read/i,
    /docker compose run --rm shoutory storage check/,
  ],
  ["no_worker", {}, /no worker was heard/i, /start the worker/i],
  ["copy_vanished", { count: 2 }, /2 servers stopped reporting/i, /then dismiss/i],
  ["figures_old", { count: 1 }, /1 server reports figures over two minutes old/i, /that server's log/i],
  ["storage_low", {}, /disk space is low/i, /add disk space/i],
  ["memory_high", {}, /short of memory/i, /more memory/i],
  ["outbox_lag", {}, /events have waited/i, /a worker runs/i],
  ["jobs_not_installed", {}, /job queue's tables are missing/i, /docker compose run --rm migrate/],
  ["job_lag", {}, /a job has been due/i, /a worker runs/i],
  ["partitions_short", {}, /too few parts/i, /ensure_partitions/],
  ["purge_overdue", { count: 3 }, /3 deletions are over a day late/i, /settles it/i],
  ["post_overdue", {}, /due post has waited/i, /a worker runs/i],
  ["stuck_operation", { count: 1 }, /1 publish stopped part way/i, /worker's log/i],
  ["reconcile_overdue", { count: 4 }, /4 unclear publishes are late/i, /network answers/i],
  ["connections_high", {}, /80% or more of the database connections/i, /max_connections/],
  ["network_failing", { provider_id: "fixture_oauth" }, /Fixture Network failed/, /status page/i],
  [
    "api_version_ending",
    { provider_id: "fixture_oauth", count: 5 },
    /Fixture Network.*: the API version Shoutory uses ends in 5 days\./,
    /Update Shoutory\./,
  ],
  [
    "api_version_ending",
    { provider_id: "fixture_oauth", count: 0 },
    /Fixture Network.*: the API version Shoutory uses has reached its end date\./,
    /Update Shoutory\./,
  ],
  [
    "token_refresh_config",
    { provider_id: "fixture_oauth", count: 1 },
    /Fixture Network.*: Shoutory cannot renew access for 1 channel\./,
    /Check this network's app credentials\./,
  ],
  ["something_new", {}, /something_new/, /server's log/i],
];

describe("what needs the operator", () => {
  it.each(CAUSES)("says %s with its first step", async (cause, detail, sentence, step) => {
    const { host } = await open(causesOf([{ cause, ...detail }]));
    expect(part(host, "causes")).toMatch(sentence);
    expect(part(host, "causes")).toMatch(step);
    expect(part(host, "causes")).not.toMatch(/nothing needs you/i);
  });

  it.each([
    ["ledger_unreadable", /run the storage check/i],
    ["jobs_not_installed", /run the migration/i],
  ])("points to the guide, and names no compose command, for %s elsewhere", async (cause, step) => {
    const { host } = await open({ ...causesOf([{ cause }]), ...growing({ compose: false }) });
    expect(part(host, "causes")).toMatch(step);
    expect(part(host, "causes")).toMatch(/as the guide says/i);
    expect(part(host, "causes")).not.toMatch(/docker compose/);
  });

  it("names in words what could not be checked", async () => {
    const causes = { ...MONITORING.causes, unavailable: ["storage_low", "memory_high"] };
    const { host } = await open({ causes: causes as Answer["causes"] });
    expect(part(host, "causes")).toMatch(/could not be checked: disk space.*memory/i);
    expect(part(host, "causes")).not.toMatch(/_/);
  });

  it.each([
    ["the causes could not be read", { list: null }],
    ["a check did not run", { unavailable: ["storage_low"] }],
  ])("never says that nothing needs the operator when %s", async (_case, change) => {
    const causes = { ...MONITORING.causes, ...change } as Answer["causes"];
    const { host } = await open({ causes });
    expect(part(host, "causes")).not.toMatch(/nothing needs you/i);
    expect(part(host, "causes")).toMatch(/could not be (read|checked)/i);
  });
});

describe("how old a figure is", () => {
  it("says a failed refresh, keeps the figures, and names them old after two minutes", async () => {
    clock();
    let fail = false;
    const { host, stub } = await openAdmin(PATH, {
      adminMonitoring: () => (fail ? refusal("service_unavailable", 503) : json({ data: MONITORING })),
    });
    expect(part(host, "requests")).not.toMatch(/old/i);
    fail = true;
    await advance(30_000);
    // Said in a region that was there before the words, so that a screen reader announces them.
    const said = [...host.querySelectorAll('main [role="status"]')].map((region) => region.textContent);
    expect(said.join(" ")).toMatch(/last refresh did not work/i);
    expect(part(host, "requests")).toContain("900");
    expect(part(host, "requests")).not.toMatch(/old/i);
    await advance(120_000);
    for (const name of ["causes", "requests", "publishing", "queue", "work", "databases"])
      expect(part(host, name), name).toMatch(/old, as of/i);
    const reads = stub.mock.calls.filter(([url]) => url === "/api/v1/admin/monitoring");
    expect(reads.length).toBeGreaterThan(1);
    const peek = (call: (typeof reads)[number]) =>
      new Headers(call[1]?.headers).get("x-shoutory-session-peek");
    // The first read is the person's own visit; the timer's reads must not keep their session alive.
    expect(peek(reads[0] as (typeof reads)[number])).toBeNull();
    expect(peek(reads[1] as (typeof reads)[number])).toBe("1");
  });

  it("names one server's figures old while the rest of the page is new", async () => {
    const old = { ...SERVER, figures_at: "2026-11-19T09:50:00.000Z", figures_old: true };
    const { host } = await open(servers(old));
    expect(part(host, "servers")).toMatch(/figures are old/i);
    expect(part(host, "requests")).not.toMatch(/old/i);
  });
});

describe("the time the figures were read", () => {
  const SECTIONS = ["causes", "servers", "requests", "publishing", "queue", "work", "databases"];

  it("is said once, under the title", async () => {
    const { host } = await open();
    expect(host.querySelector("main")?.textContent?.match(/as of/gi)).toHaveLength(1);
    // In the person's own zone, so no zone is written.
    expect(host.querySelector("main")?.textContent).toMatch(/as of [\d:]+\s?[AP]M(?! ?(UTC|GMT))/i);
    for (const name of SECTIONS) expect(part(host, name), name).not.toMatch(/as of/i);
  });

  it.each([
    ["30 seconds before the page's", "2026-11-19T09:59:30.000Z", null],
    ["90 seconds before the page's", "2026-11-19T09:58:30.000Z", /^(?!.*old).*as of/is],
    ["ten minutes before the page's", "2026-11-19T09:50:00.000Z", /old, as of/i],
  ])("is said by a section too when its own is %s", async (_what, asOf, said) => {
    const { host } = await open({ requests: { ...MONITORING.requests, as_of: asOf } });
    if (said === null) expect(part(host, "requests")).not.toMatch(/as of/i);
    else expect(part(host, "requests")).toMatch(said);
    expect(part(host, "queue")).not.toMatch(/as of/i);
  });

  it.each([
    ["this moment", "2026-11-19T10:00:00.000Z", "just now"],
    ["four seconds ago", "2026-11-19T09:59:56.000Z", "just now"],
    ["five seconds ago", "2026-11-19T09:59:55.000Z", "5 seconds ago"],
  ])("says when a server was heard %s", async (_what, seen, said) => {
    const { host } = await open({
      ...servers({ ...SERVER, seen_at: seen }),
      queue: { ...MONITORING.queue, worker: { running: true, seen_at: seen } },
    });
    const heard = host.querySelector('[data-testid="monitoring-servers"] tbody tr td:last-child');
    expect(heard?.textContent).toBe(said);
    expect(part(host, "queue")).toContain(`Running, heard ${said}`);
  });
});

describe("what a figure stands for", () => {
  it("says that mail is not set up, not that none is waiting", async () => {
    const { host } = await open({ work: { ...MONITORING.work, mail_set_up: false } });
    const main = host.querySelector("main") as HTMLElement;
    expect(byText(main, "dt", "Mail").nextElementSibling?.textContent).toBe("Mail is not set up");
  });

  it("says that the request figures count stopped servers too", async () => {
    const { host } = await open();
    expect(part(host, "requests")).toMatch(/every server that reported in this time, stopped ones too/i);
  });
});

describe("a missing figure", () => {
  it("is not available, while a zero stays a zero", async () => {
    const bare = {
      ...SERVER,
      cpu: { used: null, allowed: null },
      memory: { peak: null, limit: null, machine: null },
      storage: { free: null, total: null },
      requests_hour: null,
    };
    const queue = { ...MONITORING.queue, jobs_installed: false, job_lag_seconds: null, stuck: 0 };
    const work = { ...MONITORING.work, mail: null } as unknown as Answer["work"];
    const { host } = await open({ ...servers(bare), queue, work });
    const row = host.querySelector('[data-testid="monitoring-servers"] tbody tr')?.textContent ?? "";
    expect(row.match(/not available/gi)).toHaveLength(4);
    expect(part(host, "queue")).toMatch(/job queue is not installed/i);
    const value = (name: string) =>
      byText(host.querySelector("main") as HTMLElement, "dt", name).nextElementSibling?.textContent;
    expect(value("Stalled publishes")).toBe("0");
    expect(value("Mail")).toMatch(/not available/i);
  });

  it.each([
    [0, /^None$/],
    [90, /^90 sec$/],
    [null, /not available/i],
  ])("says of the oldest overdue post, at %s seconds, %s", async (seconds, said) => {
    const { host } = await open({ queue: { ...MONITORING.queue, overdue_oldest_seconds: seconds } });
    const main = host.querySelector("main") as HTMLElement;
    expect(byText(main, "dt", "Oldest overdue post").nextElementSibling?.textContent).toMatch(said);
  });

  it("shows the line to run where the statistics grant is missing, and says the count is about", async () => {
    const limited = {
      ...DATABASE,
      connections_about: true,
      connections_own: null,
      connections_other: null,
      longest_transaction_seconds: null,
      standbys: [{ caught_up: false, delay_seconds: null }],
    };
    const { host } = await open({ databases: { ...MONITORING.databases, list: [limited] } });
    expect(part(host, "databases")).toMatch(/about 14 of 97/i);
    const line = host.querySelector('[data-testid="monitoring-databases"] code');
    expect(line?.textContent).toBe(
      "GRANT pg_read_all_stats TO shoutory_definer WITH INHERIT TRUE, SET FALSE;",
    );
    expect(line?.closest('[dir="ltr"]')).not.toBeNull();
    expect(part(host, "databases")).toMatch(/not available/i);
  });
});

// Last heard six minutes before the page was read, as a server that stopped is on a real install.
const LAST = "2026-11-19T09:54:00.000Z";
const gone = {
  ...SERVER,
  id: "0190a000-0000-7000-8000-00000000cd34",
  state: "vanished",
  name: "gone",
  seen_at: LAST,
  figures_at: LAST,
  figures_old: true,
};

const WHEN = "2099-01-01T09:00";
// What the field holds is a wall time in the person's zone, which here is the browser's.
const notice = { text: "Down on Friday", ends_at: new Date(WHEN).toISOString() };
const saved = (answer: object | null) => () => json({ data: { notice: answer } });
const at = <T extends HTMLElement = HTMLElement>(host: ParentNode, id: string) =>
  host.querySelector(`[data-testid="${id}"]`) as T;
const sent = (stub: Awaited<ReturnType<typeof openAdmin>>["stub"]) =>
  callsTo(stub, "PUT", "/api/v1/admin/notice").map(([, init]) => {
    const body = JSON.parse(String(init?.body)) as { text: string; ends_at?: string };
    return body.ends_at ? { ...body, ends_at: new Date(body.ends_at).toISOString() } : body;
  });
const fill = async (host: ParentNode, text: string, when: string) => {
  typeInto(at<HTMLTextAreaElement>(host, "notice-text"), text);
  typeInto(at<HTMLInputElement>(host, "notice-ends"), when);
  click(at(host, "notice-save"));
  await settle();
};
const beforeItsEnd = () => vi.setSystemTime(new Date("2098-12-20T00:00:00Z"));

describe("the notice to everyone", () => {
  beforeEach(beforeItsEnd);
  afterEach(() => {
    vi.useRealTimers();
  });

  it("is saved after the password with its end in the person's zone, and shows at once", async () => {
    const api = needsPassword("saveNotice", saved(notice));
    const { host, stub } = await openAdmin(PATH, { ...answering(), ...api });
    await fill(host, notice.text, WHEN);
    await confirmPassword();
    await settle();
    expect(sent(stub)).toEqual([notice, notice]);
    expect(at(host, "instance-notice").textContent).toContain(notice.text);
  });

  it("holds what was saved and takes it down", async () => {
    const { host, stub } = await openAdmin(PATH, {
      ...answering(),
      admin: () => json({ data: { admin: true, notice } }),
      saveNotice: saved(null),
    });
    expect(at<HTMLTextAreaElement>(host, "notice-text").value).toBe(notice.text);
    expect(at<HTMLInputElement>(host, "notice-ends").value).toBe(WHEN);
    click(at(host, "notice-clear"));
    await settle();
    expect(sent(stub)).toEqual([{ text: "" }]);
    expect(at(host, "instance-notice")).toBeNull();
    expect(at<HTMLTextAreaElement>(host, "notice-text").value).toBe("");
    // The button left with the notice: focus goes to where the next one is written.
    expect(document.activeElement).toBe(at(host, "notice-text"));
  });

  it.each([
    ["an end that has passed", "2000-01-01T09:00"],
    ["an end over 30 days off", "2099-03-01T09:00"],
  ])("sends nothing for %s, and says so at the field", async (_name, when) => {
    const { host, stub } = await openAdmin(PATH, answering());
    await fill(host, "Down", when);
    expect(sent(stub)).toEqual([]);
    expect(at(host, "notice-form").textContent).toMatch(/within the next 30 days/i);
  });
});

describe("what the notice's form holds", () => {
  beforeEach(beforeItsEnd);
  afterEach(() => {
    vi.useRealTimers();
  });

  it("takes in a notice changed elsewhere, and keeps what someone is typing", async () => {
    let held = notice;
    const { host } = await openAdmin(PATH, {
      ...answering(),
      admin: () => json({ data: { admin: true, notice: held } }),
    });
    const elsewhere = async (text: string) => {
      held = { ...notice, text };
      await act(async () => void window.dispatchEvent(new Event("focus")));
      await settle();
    };
    await elsewhere("Down on Saturday");
    expect(at<HTMLTextAreaElement>(host, "notice-text").value).toBe("Down on Saturday");
    typeInto(at<HTMLTextAreaElement>(host, "notice-text"), "Down on Mon");
    await elsewhere("Down on Sunday");
    expect(at<HTMLTextAreaElement>(host, "notice-text").value).toBe("Down on Mon");
  });

  it("offers no removal of a notice that has ended", async () => {
    const ended = { ...notice, ends_at: "2000-01-01T09:00:00.000Z" };
    const { host } = await openAdmin(PATH, {
      ...answering(),
      admin: () => json({ data: { admin: true, notice: ended } }),
    });
    expect(at(host, "notice-clear")).toBeNull();
    expect(at<HTMLTextAreaElement>(host, "notice-text").value).toBe("");
  });

  it("is not lost where a timed read finds the session ended", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    let ended = false;
    const { host } = await openAdmin(PATH, {
      adminMonitoring: () => (ended ? refusal("unauthenticated", 401) : json({ data: MONITORING })),
    });
    typeInto(at<HTMLTextAreaElement>(host, "notice-text"), "Half written");
    ended = true;
    await advance(30_000);
    await settle();
    expect(at<HTMLTextAreaElement>(host, "notice-text")?.value).toBe("Half written");
  });
});

describe("a server that stopped", () => {
  it("has its figures greyed, and says when it was last heard", async () => {
    const { host } = await open(servers(SERVER, gone));
    const [running, stopped] = [...host.querySelectorAll('[data-testid="monitoring-servers"] tbody tr')];
    const greyed = (row: Element | undefined) =>
      [...(row?.querySelectorAll("td") ?? [])].map((cell) => cell.classList.contains("text-text-muted"));
    // The second cell holds the state and its warnings, which are never greyed.
    expect(greyed(running)).toEqual([false, false, false, false, false, false, false]);
    expect(greyed(stopped)).toEqual([false, true, true, true, true, true, true]);
    expect(stopped?.querySelector("td:last-child")?.textContent).toBe("6 minutes ago");
  });
});

describe("the servers", () => {
  it("offers Dismiss on a vanished one only, sends it and reads again", async () => {
    const { host, stub } = await open(servers(SERVER, gone));
    const buttons = [...host.querySelectorAll<HTMLElement>('[data-testid^="dismiss-"]')];
    expect(buttons.map((button) => button.getAttribute("data-testid"))).toEqual([`dismiss-${gone.id}`]);
    const reads = () => stub.mock.calls.filter(([url]) => url === "/api/v1/admin/monitoring").length;
    const before = reads();
    click(buttons[0] as HTMLElement);
    await settle();
    expect(callsTo(stub, "POST", `/api/v1/admin/copies/${gone.id}/dismiss`)).toHaveLength(1);
    expect(reads()).toBeGreaterThan(before);
    // The button left with its row: focus goes to the heading of the list.
    expect(document.activeElement?.textContent).toBe("Servers");
  });

  it("says since when each running server is up, in the person's own zone", async () => {
    const { host } = await open(servers(SERVER, gone));
    const rows = [...host.querySelectorAll('[data-testid="monitoring-servers"] tbody tr th')];
    expect(rows[0]?.textContent).toMatch(/up since November 19, 2026/i);
    expect(rows[0]?.textContent).not.toMatch(/GMT|UTC/);
    expect(rows[1]?.textContent).not.toMatch(/up since/i);
  });

  it("totals two running servers, and names two versions side by side", async () => {
    const other = { ...SERVER, id: "0190a000-0000-7000-8000-00000000ef56", version: "1.2.4" };
    const copies = { ...MONITORING.copies, list: [SERVER, other], versions: ["1.2.3", "1.2.4"] };
    const { host } = await open({ copies });
    expect(host.querySelector('[data-testid="monitoring-servers"] tfoot')?.textContent).toMatch(
      /all running servers.*0\.25.*120/i,
    );
    expect(part(host, "servers")).toMatch(/different versions: 1\.2\.3.*1\.2\.4/i);
  });

  it.each([
    ["no server is heard of", [], /no server has reported yet/i],
    ["a server was killed for memory", [{ ...SERVER, kills_day: 2 }], /killed for memory 2 times/i],
    ["a worker has no video tool", [{ ...SERVER, role: "worker", ffmpeg: null }], /video is off/i],
  ])("says so where %s", async (_what, list, said) => {
    const { host } = await open(servers(...list));
    expect(part(host, "servers")).toMatch(said);
  });
});

describe("what a server's row holds", () => {
  it("puts a server's state and its Dismiss beside its name, not inside it", async () => {
    const { host } = await open(servers(SERVER, gone));
    const rows = [...host.querySelectorAll('[data-testid="monitoring-servers"] tbody tr')];
    // The name heads the row and is read with every figure in it, so it holds no state and no button.
    expect(rows.map((row) => row.querySelector("th button"))).toEqual([null, null]);
    expect(rows.map((row) => row.querySelector("th + td")?.textContent)).toEqual([
      "Running",
      expect.stringMatching(/^Stopped reporting.*Dismiss/),
    ]);
  });

  it("says that the list holds only so many once it is full", async () => {
    const many = Array.from({ length: 200 }, (_, index) => ({ ...SERVER, id: `copy-${index}` }));
    const { host } = await open(servers(...many));
    expect(part(host, "servers")).toMatch(/first 200 servers/i);
  });

  it("shows what a server reports as text in its own direction", async () => {
    const { host } = await open(servers({ ...SERVER, name: "<b>bold</b>", version: "9.9.9" }));
    const names = [...host.querySelectorAll('[data-testid="monitoring-servers"] bdi')];
    expect(names.map((name) => name.textContent)).toEqual(expect.arrayContaining(["<b>bold</b>"]));
    expect(host.querySelector('[data-testid="monitoring-servers"] b')).toBeNull();
  });
});

describe("publishing", () => {
  it("names networks as the server does, and says what the reasons cover", async () => {
    const publishing = {
      ...MONITORING.publishing,
      reasons: [{ provider_id: "fixture_oauth", reason: "retryable_before_send", total: 2 }],
      paused: [{ provider_id: "fixture_oauth", reason: "channel_disabled", total: 3 }],
      api_versions: [
        { provider_id: "fixture_oauth", expires_on: "2027-03-01" },
        { provider_id: "fixture_instance", expires_on: null },
      ],
    };
    const { host } = await open({ publishing });
    const text = part(host, "publishing");
    expect(text).toContain("Fixture Network");
    expect(text).toMatch(/of the last 7 days, where the reason is known/i);
    expect(text).toMatch(/failed before sending, will not retry/);
    expect(text).toMatch(/the channel is turned off/);
    expect(text).toMatch(/counts again when it ends/i);
    expect(text).toMatch(/March 1, 2027/);
    expect(text).toMatch(/no date announced.*Instance Network/i);
  });

  it("counts a version's days from the server's day, whatever this computer's clock says", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2031-07-04T12:00:00Z") });
    try {
      const publishing = {
        ...MONITORING.publishing,
        api_versions: [{ provider_id: "fixture_oauth", expires_on: "2027-03-01" }],
      };
      const { host } = await open({ publishing, now: "2027-02-19T23:30:00.000Z" });
      expect(part(host, "publishing").replace(/[⁦-⁩]/g, "")).toContain("Version expires in 10 days");
    } finally {
      vi.useRealTimers();
    }
  });

  it("says that nothing has finished instead of showing a table of nothing", async () => {
    const publishing = { ...MONITORING.publishing, day: [], week: [] };
    const { host } = await open({ publishing });
    expect(part(host, "publishing")).toMatch(/no post has finished in the last 7 days/i);
  });
});
