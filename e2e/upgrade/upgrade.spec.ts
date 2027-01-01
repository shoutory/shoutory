// A database of the published release, with rows in it, is upgraded by this checkout's migrations while that release
// runs on it. One app container runs at a time, and every provider call goes to the simulators.
import { spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { type APIRequestContext, expect, request, test } from "@playwright/test";
import {
  prepareSimulators,
  publishSimulators,
  removeSimulatorFiles,
  simulators,
} from "../fixtures/simulators";
import { seen } from "../support/control";
import { waitForLink } from "../support/mail";
import { APP_ORIGIN, composeInStack, printedAdminLink, type Stack, startStack } from "../support/stack";

// Release 0.7.0, by the digest of its image index.
const RELEASED =
  "ghcr.io/shoutory/shoutory@sha256:d90e8214499d2ea1c924815ea8ccc581805844c0d827e39ae5b2b75cd58918c7";
const HEAD = "shoutory-upgrade-head:local";
const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const SCHEDULE_LEAD_MS = 120_000;

function docker(args: string[]): void {
  const done = spawnSync("docker", args, { cwd: ROOT, stdio: "inherit", timeout: 600_000 });
  if (done.status !== 0) throw new Error(`docker ${args[0]} exited ${done.status}`);
}

// Starts the app container again on `image` and waits until it is ready.
const runApp = (image: string) =>
  composeInStack(
    [
      "up",
      "--detach",
      "--no-deps",
      "--no-build",
      "--force-recreate",
      "--wait",
      "--wait-timeout",
      "300",
      "shoutory",
    ],
    false,
    { SHOUTORY_IMAGE: image },
  );

async function answered<T>(response: ReturnType<APIRequestContext["get"]>): Promise<T> {
  const got = await response;
  if (!got.ok()) throw new Error(`${got.url()} answered ${got.status()}: ${await got.text()}`);
  // A created row and a route of the public API come inside `data`.
  const body = (await got.json()) as { data?: unknown };
  return (body.data ?? body) as T;
}

interface Client {
  readonly api: APIRequestContext;
  readonly workspace: string;
  readonly channel: string;
}

// The founder, through the routes the release has: the printed admin link, an organization, a workspace, a channel.
async function founder(api: APIRequestContext): Promise<Client> {
  const password = randomBytes(18).toString("base64url");
  const email = "upgrade-founder@e2e.test";
  const token = new URL(printedAdminLink()).hash.slice(1);
  await answered(api.post("/api/auth/admin-link", { data: { token, name: "Founder", email, password } }));
  await answered(api.post("/api/auth/sign-in/email", { data: { email, password } }));
  const organization = await answered<{ id: string }>(
    api.post("/api/v1/organizations", { data: { name: "Upgrade agency", type: "agency" } }),
  );
  const workspace = await answered<{ id: string }>(
    api.post("/api/v1/workspaces", {
      data: { organization_id: organization.id, name: "Upgrade client", default_tz: "UTC" },
    }),
  );
  const connected = await answered<{ channel_id: string }>(
    api.post(`/api/v1/workspaces/${workspace.id}/connect/discord/secret`, {
      data: { secret: simulators().discordWebhook },
    }),
  );
  return { api, workspace: workspace.id, channel: connected.channel_id };
}

const newSession = () =>
  request.newContext({
    baseURL: APP_ORIGIN,
    ignoreHTTPSErrors: true,
    extraHTTPHeaders: { origin: APP_ORIGIN, "x-shoutory-client": "web" },
  });

// The token a link carries after `#`, which no server log sees.
const tokenOf = (link: string) => new URL(link).hash.slice(1).replace(/^token=/, "");

// A second person who may approve, since nobody approves a post they sent for approval: an Admin who joins by a link.
async function invitedAdmin(client: Client): Promise<APIRequestContext> {
  const email = "upgrade-admin@e2e.test";
  const password = randomBytes(18).toString("base64url");
  const invitations = `/api/v1/workspaces/${client.workspace}/invitations`;
  const invitation = { email, role_key: "admin", send_mail: false };
  const { link } = await send<{ link: string }>(client.api, invitations, invitation);
  const api = await newSession();
  const token = tokenOf(link);
  const account = { name: "Admin", email, password, invitation_token: token };
  await answered(api.post("/api/auth/sign-up/email", { data: account }));
  const verification = tokenOf(await waitForLink({ to: email, path: "/auth/verify" }));
  await answered(api.post("/api/auth/verify-email", { data: { token: verification } }));
  await answered(api.post("/api/auth/sign-in/email", { data: { email, password } }));
  await send(api, "/api/v1/invitations/accept", { token });
  await answered(
    client.api.put(`/api/v1/workspaces/${client.workspace}/approval-policy`, {
      data: {
        expected_version: null,
        deletes_need_approval: false,
        covered_origins: null,
        steps: [{ kind: "role", min_approvals: 1, role_key: "admin" }],
      },
    }),
  );
  return api;
}

// A write of the public API names itself, so a repeat of it does nothing twice.
const send = <T>(api: APIRequestContext, url: string, data: object, headers: Record<string, string> = {}) =>
  answered<T>(api.post(url, { data, headers: { "idempotency-key": randomUUID(), ...headers } }));

const posts = ({ workspace }: Client) => `/api/v1/workspaces/${workspace}/posts`;

async function draft(client: Client, text: string): Promise<string> {
  const variant = { channel_id: client.channel, locale: null, post_type: "text", text, parts: [] };
  const data = { draft: { variants: [{ ...variant, settings: {}, media: [] }] } };
  return (await send<{ id: string }>(client.api, posts(client), data)).id;
}

const statusOf = async (client: Client, post: string) =>
  (await answered<{ status: string }>(client.api.get(`${posts(client)}/${post}`))).status;

const published = (client: Client, post: string) =>
  expect.poll(() => statusOf(client, post)).toBe("published");

// A publish and a schedule by a session name the version it read, as the app does; the release takes no notice.
async function versionRead(client: Client, post: string): Promise<Record<string, string>> {
  const url = `${posts(client)}/${post}`;
  const found = await answered<{ current_version_id: string }>(client.api.get(url));
  return { "if-match": `"${found.current_version_id}"` };
}

async function publishNow(client: Client, text: string): Promise<void> {
  const post = await draft(client, text);
  await send(client.api, `${posts(client)}/${post}/publish`, {}, await versionRead(client, post));
  await published(client, post);
}

interface Scheduled {
  readonly outcome: string;
  readonly request_id: string | null;
}

async function schedule(
  client: Client,
  post: string,
  at: number,
  requireApproval: boolean,
): Promise<Scheduled> {
  const data = {
    local_due: new Date(at).toISOString().slice(0, 16),
    due_tz: "UTC",
    require_approval: requireApproval,
  };
  const url = `${posts(client)}/${post}/schedule`;
  return send<Scheduled>(client.api, url, data, await versionRead(client, post));
}

const approvalState = async (client: Client, id: string) =>
  (
    await answered<{ state: string }>(
      client.api.get(`/api/v1/workspaces/${client.workspace}/approval-requests/${id}`),
    )
  ).state;

// Every text the simulator was sent, in order: a post sent twice shows twice.
const sentTexts = async () => (await seen()).discord.stored.map(({ text }) => text);

// Hands the stack's addresses and settings to the helpers, which read them from the environment.
function announce(stack: Stack, files: Awaited<ReturnType<typeof prepareSimulators>>): void {
  const { simulatorPort, controlPort, controlToken, env } = stack;
  publishSimulators(files, { port: simulatorPort, controlPort, controlToken });
  process.env.SHOUTORY_E2E_PROJECT = stack.project;
  process.env.SHOUTORY_E2E_MAIL_URL = stack.mailUrl;
  for (const [name, value] of Object.entries(env)) {
    if (name.startsWith("SHOUTORY_") && value !== undefined) process.env[name] = value;
  }
}

// What is in the database before the upgrade: a published post, one waiting for approval and one due soon.
async function seed(client: Client): Promise<{ waiting: string; requestId: string; due: string }> {
  await publishNow(client, "published before the upgrade");
  const waiting = await draft(client, "waits for approval");
  const asked = await schedule(client, waiting, Date.now() + 24 * 3600_000, true);
  expect(asked.outcome).toBe("needs_approval");
  const due = await draft(client, "scheduled before the upgrade");
  await schedule(client, due, Date.now() + SCHEDULE_LEAD_MS, false);
  return { waiting, requestId: asked.request_id ?? "", due };
}

test("a 0.7.0 database with rows upgrades to head and the 0.7.0 app still publishes on it", async () => {
  docker(["build", "-f", "docker/Dockerfile", "-t", HEAD, "."]);
  const files = await prepareSimulators();
  let stack: Stack | undefined;
  const api = await newSession();
  let admin: APIRequestContext | undefined;
  try {
    stack = startStack(files.env, RELEASED);
    announce(stack, files);
    const client = await founder(api);
    admin = await invitedAdmin(client);
    const { waiting, requestId, due } = await seed(client);

    const migrated = composeInStack(["run", "--rm", "--no-deps", "migrate"], false, { SHOUTORY_IMAGE: HEAD });
    expect(migrated.stdout).toMatch(/applied 0018_/);
    expect(await statusOf(client, due)).toBe("scheduled");

    // The release starts again on the upgraded database, as an operator who goes back to it does.
    runApp(RELEASED);
    await published(client, due);
    await publishNow(client, "published by 0.7.0 after the upgrade");
    expect(await approvalState(client, requestId)).toBe("open");
    await send(admin, `/api/v1/workspaces/${client.workspace}/approval-requests/${requestId}/decide`, {
      decision: "approve",
    });
    expect(await approvalState(client, requestId)).toBe("approved");
    expect(await statusOf(client, waiting)).toBe("scheduled");

    runApp(HEAD);
    await publishNow(client, "published by this checkout");

    expect(await sentTexts()).toEqual([
      "published before the upgrade",
      "scheduled before the upgrade",
      "published by 0.7.0 after the upgrade",
      "published by this checkout",
    ]);
  } catch (error) {
    stack?.saveServerSide();
    throw error;
  } finally {
    await api.dispose();
    await admin?.dispose();
    stack?.down();
    removeSimulatorFiles(files);
    spawnSync("docker", ["image", "rm", "--force", HEAD], { stdio: "ignore" });
  }
});
