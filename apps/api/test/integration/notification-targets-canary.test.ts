import { EgressError } from "@shoutory/provider-sdk/egress/errors";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { leaks } from "../support/canary.js";
import { bodyOf, chatEgress, KINDS, type Kind } from "../support/chat-targets.js";
import { addWorkspaceMember, seedOrganization, seedWorkspace, signedUser } from "../support/tenancy.js";
import { type Fixture, startFixture, WEB } from "./auth/harness.js";

// A target's secret (a Slack or Discord address ends in it, a Telegram token is it) is sealed and write-only: one
// canary for each kind is asserted absent, in raw, percent-encoded, hex, base64 and JSON-escaped form, from every
// surface a failure or a read could reach: the logs, the answers of save, list, test and rotate, the audit rows, and
// the rows a failed delivery and its notices leave.
const CANARY: Record<Kind, string> = {
  slack: "slack-canary-hook-0001",
  discord: "discord-canary-hook-0002",
  telegram: "telegram-canary-hook-0003",
};
const egress = chatEgress();
let fx: Fixture;
let ws: string;
let admin: { id: string; cookie: string };
const answers: string[] = [];
const TARGETS = () => `/api/v1/workspaces/${ws}/notification-targets`;

let counter = 0;
const send = async (method: string, path: string, body?: unknown) => {
  const answer = await fx.app.request(
    path,
    {
      method,
      headers: { ...WEB, cookie: admin.cookie, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    },
    { incoming: { socket: { remoteAddress: `192.0.2.${(++counter % 250) + 1}` } } },
  );
  answers.push(`${method} ${path} ${answer.status} ${await answer.clone().text()}`);
  return answer;
};

beforeAll(async () => {
  fx = await startFixture({ targetFetch: egress.forKind, secrets: Object.values(CANARY) });
  admin = await signedUser(fx, "ntk-admin");
  ws = await seedWorkspace(fx, await seedOrganization(fx, admin.id));
  await addWorkspaceMember(fx, ws, admin.id, "admin");
  for (const kind of KINDS) {
    const saved = await send("POST", TARGETS(), bodyOf(kind, CANARY[kind]));
    expect(saved.status, `${kind} ${await saved.clone().text()}`).toBe(201);
    const id = ((await saved.json()) as { data: { id: string } }).data.id;
    // A client library puts the whole address into its error text, the way a careless one does.
    egress.answer((request) => {
      throw new Error(`request to ${request.url} failed with ${JSON.stringify(request.body ?? "")}`);
    });
    await send("POST", `${TARGETS()}/${id}/test`, {});
    egress.answer(() => {
      throw new EgressError({ class: "timeout", host: "h", effect: "possible" });
    });
    await send("POST", `${TARGETS()}/${id}/test`, {});
    egress.reset();
    await send("POST", `${TARGETS()}/${id}/test`, {});
    await send("PUT", `${TARGETS()}/${id}`, bodyOf(kind, `${CANARY[kind]}-rotated`));
    await send("GET", TARGETS());
  }
});
afterAll(() => fx.close());

const rowsText = async (sql: string) => JSON.stringify((await fx.admin((client) => client.query(sql))).rows);

const SURFACES: [string, () => Promise<string>][] = [
  ["the logs", async () => fx.logged.join("\n")],
  ["the answers of save, test, rotate and list", async () => answers.join("\n")],
  [
    "the audit rows",
    () => rowsText("SELECT action, resource_kind, resource_id, metadata FROM app.audit_logs"),
  ],
  [
    "the rows of the deliveries and the notices",
    () =>
      rowsText(
        `SELECT d.last_error_code, d.state FROM app.notification_deliveries d
       UNION ALL SELECT n.kind, n.vars::text FROM app.notifications n
       UNION ALL SELECT e.template, e.vars::text FROM app.email_outbox e`,
      ),
  ],
];
const SECRETS = (): string[] => [
  ...Object.values(CANARY),
  ...Object.values(CANARY).map((secret) => `${secret}-rotated`),
  ...Object.values(CANARY).map((secret) => `123456789:${secret}`),
];

describe("a target's secret", () => {
  it.each(SURFACES)("is absent from %s, in every form", async (_name, surface) => {
    expect(await surface()).not.toBe("");
    expect(leaks(await surface(), SECRETS())).toEqual([]);
  });

  it("was read back by none of the answers: a list names the targets and holds no address", async () => {
    const listed = await send("GET", TARGETS());
    const rows = ((await listed.json()) as { data: Record<string, unknown>[] }).data;
    expect(rows.map((row) => Object.keys(row).sort())).toEqual(
      KINDS.map(() => ["event_groups", "failing_since", "id", "kind", "last_error_code", "name"].sort()),
    );
  });
});
