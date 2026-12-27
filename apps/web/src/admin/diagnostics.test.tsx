import { afterEach, describe, expect, it } from "vitest";
import {
  type Api,
  byText,
  click,
  closeApp,
  DATABASE,
  json,
  MONITORING,
  openAdmin,
  SERVER,
  settle,
} from "../../test/support/app";

afterEach(() => {
  Reflect.deleteProperty(navigator, "clipboard");
  closeApp();
});

type Answer = typeof MONITORING;
type Change = Partial<Record<keyof Answer, unknown>>;

const answering = (change: Change = {}): Api => ({
  adminMonitoring: () => json({ data: { ...MONITORING, ...change } }),
});
const open = (change: Change = {}) => openAdmin("/admin/monitoring", answering(change));
const servers = (...list: object[]) => ({ copies: { ...MONITORING.copies, list } });
const press = (host: HTMLElement) =>
  click(byText(host.querySelector("main") as HTMLElement, "button", "Copy diagnostics"));

const CANARIES = ["canary-host.internal", "canary_db_acme", "Canary Workspace", "test-secret-canary"];

function seeded(): Answer {
  const [host, database, workspace, secret] = CANARIES as [string, string, string, string];
  const server = { ...SERVER, name: host, workspace_name: workspace, secret };
  return {
    ...MONITORING,
    causes: { ...MONITORING.causes, list: [{ cause: "storage_low" }] },
    copies: { ...MONITORING.copies, list: [server, { ...server, id: "0190a000-9999", version: "1.2.2" }] },
    databases: { ...MONITORING.databases, list: [{ ...DATABASE, name: database }] },
    workspace,
  } as Answer;
}

async function copied(answer: Change): Promise<string> {
  const writes: string[] = [];
  const writeText = async (text: string) => void writes.push(text);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  const { host } = await open(answer);
  press(host);
  await settle();
  expect(host.querySelector("main")?.textContent).toMatch(/copied/i);
  return writes[0] ?? "";
}

describe("Copy diagnostics", () => {
  it("is the page's one main button", async () => {
    const { host } = await open(servers(SERVER, { ...SERVER, id: "gone-cd34", state: "vanished" }));
    const main = [...host.querySelectorAll("main button")].filter(
      (button) => !button.className.includes("bg-surface"),
    );
    expect(main.map((button) => button.textContent)).toEqual(["Copy diagnostics"]);
  });

  it("holds versions, figures and codes, and no name, address or secret", async () => {
    const text = await copied(seeded());
    for (const canary of CANARIES) expect(text).not.toContain(canary);
    expect(text).not.toContain(SERVER.id);
    expect(text).toMatch(/causes: storage_low/);
    expect(text).toMatch(/all 1\.2\.3 ab12/);
    expect(text).toMatch(/1\.2\.2 9999/);
    expect(text).toMatch(/published=41/);
    expect(text).toMatch(/^tight=none$/m);
    expect(text).toMatch(/up_since=2026-11-19T08:00:00\.000Z/);
    expect(text).toMatch(/^request figures count stopped servers too$/m);
  });

  it("holds no long fraction, and says where mail is not set up", async () => {
    const busy = { ...SERVER, cpu: { used: 0.123456789, allowed: 2 } };
    const queue = { ...MONITORING.queue, job_lag_seconds: 12.000000000000002 };
    const work = { ...MONITORING.work, mail_set_up: false };
    const text = await copied({ ...servers(busy), queue, work });
    expect(text).toMatch(/cores=0\.12\/2 /);
    expect(text).toMatch(/job_lag_s=12 /);
    expect(text).toMatch(/^mail: not set up \| webhooks: /m);
  });

  it("stays within 16 KB and says how many servers it left out", async () => {
    const many = Array.from({ length: 200 }, (_, index) => ({ ...SERVER, id: `copy-${1000 + index}` }));
    const text = await copied(servers(...many));
    expect(new TextEncoder().encode(text).length).toBeLessThanOrEqual(16_384);
    expect(text).toMatch(/\d+ more servers left out/);
  });

  it("shows the text to copy by hand where the clipboard refuses", async () => {
    const writeText = () => Promise.reject(new DOMException("refused", "NotAllowedError"));
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const { host } = await open();
    press(host);
    await settle();
    expect(host.querySelector<HTMLTextAreaElement>("main textarea")?.value).toMatch(/causes:/);
  });
});
