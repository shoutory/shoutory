import { randomUUID } from "node:crypto";
import { createServer } from "node:net";
import { SealedSecret, type StoredSecret, seal } from "@shoutory/core/crypto";
import { NOTIFYING_EVENT_TYPES } from "@shoutory/core/events/catalog";
import type { AppPool } from "@shoutory/db/pool";
import { EgressError } from "@shoutory/provider-sdk/egress/errors";
import { listenLoopback } from "@shoutory/provider-sdk/loopback";
import { describe, expect, it, vi } from "vitest";
import { confirmationHandler } from "../../src/jobs/confirmation-read-back.js";
import { createMailSender } from "../../src/jobs/mail-sender.js";
import { notificationHandlers } from "../../src/jobs/notifications.js";
import type { OutboxHandlers } from "../../src/jobs/outbox-relay.js";
import { createTargetDelivery } from "../../src/jobs/target-delivery.js";
import { createWebhookDelivery } from "../../src/jobs/webhook-delivery.js";
import { webhookFanoutHandler } from "../../src/jobs/webhook-fanout.js";
import { enqueueMail } from "../../src/mail/enqueue.js";
import { notificationTargetAad } from "../../src/notify/targets/secret.js";
import { newWebhookSecret, sealWebhookSecret, webhookSecretAad } from "../../src/webhooks/secret.js";
import { ledgerKeys } from "../support/ledger-credentials.js";
import {
  admin,
  appPool,
  type Env,
  logger,
  makeEnv,
  newWorkspace,
  plant,
  rows,
  useDispatchEnv,
  workerPool,
} from "../support/ledger-dispatch-env.js";
import { publicLookup } from "../support/webhook-world.js";

// A post that went out stays out once: whatever runs after the send may fail and run again, and none of it may
// lead to a second create at the network.
useDispatchEnv();

const PEPPER = new SealedSecret("publish-after-send-pepper-0123456789");

interface Sent {
  e: Env;
  ws: string;
  op: string;
}
// How often the failure that was put in was reached.
type Failing = (sent: Sent) => Promise<number>;

// A transport that fails every request as the real client does when the network fails.
const refusing = (hits: { count: number }) => async (): Promise<never> => {
  hits.count += 1;
  throw new EgressError({ class: "network", host: "hooks.example.test" });
};

// The pool as it is, except that the one statement named fails.
function refusingStatement(pool: AppPool, statement: string, hits: { count: number }): AppPool {
  const connect = async () => {
    const client = await pool.connect();
    return new Proxy(client, {
      get(target, property) {
        if (property !== "query") {
          const value = Reflect.get(target, property);
          return typeof value === "function" ? value.bind(target) : value;
        }
        return async (sql: unknown, ...rest: unknown[]) => {
          if (String(sql).includes(statement)) {
            hits.count += 1;
            throw new Error("the injected failure");
          }
          return (target.query as (...args: unknown[]) => unknown)(sql, ...rest);
        };
      },
    });
  };
  return new Proxy(pool, {
    get: (target, property) => (property === "connect" ? connect : Reflect.get(target, property)),
  });
}

const eventOf = (sent: Sent, type: string) => ({
  id: randomUUID(),
  type,
  workspaceId: sent.ws,
  payload: { operation_id: sent.op, from: "publishing", to: "published" },
  attempts: 1,
  createdAt: new Date().toISOString(),
});

async function failTwice(sent: Sent, handler: OutboxHandlers[string], type: string): Promise<void> {
  const event = eventOf(sent, type);
  for (const _delivery of [1, 2])
    await expect(handler(event, new AbortController().signal)).rejects.toThrow();
}

const sealedColumns = (stored: StoredSecret) => [
  stored.formatVersion,
  stored.keyId,
  stored.iv,
  stored.ciphertext,
  stored.tag,
  stored.wrapIv,
  stored.wrapTag,
  stored.wrappedDek,
];
const SECRET_COLUMNS = `secret_format_version, secret_key_id, secret_iv, secret_ciphertext, secret_auth_tag,
  secret_wrap_iv, secret_wrap_tag, secret_wrapped_dek`;
const saltOf = async (ws: string) =>
  (await rows("SELECT salt FROM app.workspace_key_salts WHERE workspace_id = $1", [ws]))[0]?.salt as Buffer;

const confirmation: Failing = async (sent) => {
  const hits = { count: 0 };
  const handler = confirmationHandler({
    pool: workerPool(),
    logger,
    registry: sent.e.registry,
    adapters: sent.e.adapters,
    fetchFor: () => refusing(hits),
    credentials: sent.e.credentials,
  });
  await failTwice(sent, handler, "operation.published");
  return hits.count;
};

const notificationFanOut: Failing = async (sent) => {
  const hits = { count: 0 };
  const type = NOTIFYING_EVENT_TYPES[0] as string;
  const pool = refusingStatement(workerPool(), "app.notification_fan_out", hits);
  await failTwice(sent, notificationHandlers({ pool })[type] as OutboxHandlers[string], type);
  return hits.count;
};

const webhookFanOut: Failing = async (sent) => {
  const hits = { count: 0 };
  const pool = refusingStatement(workerPool(), "app.webhook_fanout(", hits);
  await failTwice(sent, webhookFanoutHandler({ pool, now: Date.now }), "operation.published");
  return hits.count;
};

const mailSender: Failing = async () => {
  const hits = { count: 0 };
  const server = createServer((socket) => {
    hits.count += 1;
    socket.destroy();
  });
  const port = await listenLoopback(server);
  const recipient = `after-send-${randomUUID()}@example.test`;
  await enqueueMail(
    appPool(),
    {
      workspaceId: null,
      recipient,
      template: "verify_email",
      locale: "en",
      vars: {},
      link: "https://app.example.test/verify#token",
    },
    { keys: ledgerKeys, pepper: PEPPER },
  );
  const sender = createMailSender({
    pool: workerPool(),
    keys: ledgerKeys,
    pepper: PEPPER,
    smtpUrl: new SealedSecret(`smtp://127.0.0.1:${port}`),
    from: "noreply@mail.example.test",
    publicOrigin: "https://app.example.test",
    logger,
  });
  try {
    for (const _attempt of [1, 2]) {
      await rows(
        "UPDATE app.email_outbox SET next_attempt_at = now(), claimed_until = NULL WHERE recipient = $1",
        [recipient],
      );
      expect(await sender.tick()).toBe(0);
    }
  } finally {
    await sender.stop();
    await new Promise((resolve) => server.close(resolve));
  }
  return hits.count;
};

const chatDelivery: Failing = async (sent) => {
  const hits = { count: 0 };
  const target = randomUUID();
  const stored = seal(
    "https://hooks.slack.com/services/T00000000/B00000000/after-send",
    notificationTargetAad(sent.ws, target, 1),
    ledgerKeys,
    await saltOf(sent.ws),
  );
  await rows(
    `INSERT INTO app.notification_targets (id, workspace_id, kind, name, event_groups, ${SECRET_COLUMNS})
     VALUES ($1, $2, 'slack', 'after send', ARRAY['post_failed'], $3, $4, $5, $6, $7, $8, $9, $10)`,
    [target, sent.ws, ...sealedColumns(stored)],
  );
  const [delivery] = await rows(
    `INSERT INTO app.notification_deliveries (workspace_id, target_id, kind, subject_id, level)
     SELECT $1, $2, kind, $3, 'error' FROM app.notification_kind_groups
     WHERE event_group = 'post_failed' LIMIT 1 RETURNING id`,
    [sent.ws, target, sent.op],
  );
  const sender = createTargetDelivery({
    pool: workerPool(),
    keys: ledgerKeys,
    fetchFor: () => refusing(hits),
    logger,
  });
  for (const attempt of [1, 2]) {
    await rows("UPDATE app.notification_deliveries SET next_attempt_at = now() WHERE id = $1", [
      delivery?.id,
    ]);
    expect(await sender.tick()).toBeGreaterThan(0);
    await vi.waitFor(async () => {
      const [row] = await rows("SELECT state, attempts FROM app.notification_deliveries WHERE id = $1", [
        delivery?.id,
      ]);
      expect(row).toMatchObject({ attempts: attempt });
      expect(row?.state).not.toBe("sending");
    });
  }
  await sender.stop();
  return hits.count;
};

const webhookDelivery: Failing = async (sent) => {
  const hits = { count: 0 };
  const endpoint = randomUUID();
  const stored = sealWebhookSecret(
    newWebhookSecret(),
    webhookSecretAad(sent.ws, endpoint, 1),
    ledgerKeys,
    await saltOf(sent.ws),
  );
  await rows(
    `INSERT INTO app.webhook_endpoints (id, workspace_id, url, event_types, ${SECRET_COLUMNS})
     VALUES ($1, $2, 'https://hooks.example.test/in', ARRAY['operation.published'], $3, $4, $5, $6, $7, $8, $9, $10)`,
    [endpoint, sent.ws, ...sealedColumns(stored)],
  );
  await rows("INSERT INTO app.webhook_endpoint_sequences (workspace_id, endpoint_id) VALUES ($1, $2)", [
    sent.ws,
    endpoint,
  ]);
  const plan = webhookFanoutHandler({ pool: workerPool(), now: Date.now });
  await plan(eventOf(sent, "operation.published"), new AbortController().signal);
  const sender = createWebhookDelivery({
    pool: workerPool(),
    keys: ledgerKeys,
    egress: { fetch: refusing(hits), lookup: publicLookup },
    logger,
  });
  for (const attempt of [1, 2]) {
    await rows(
      "UPDATE app.webhook_deliveries SET next_attempt_at = now() WHERE endpoint_id = $1 AND status = 'pending'",
      [endpoint],
    );
    expect(await sender.tick()).toBe(1);
    await vi.waitFor(async () => {
      const done = await rows(
        "SELECT 1 FROM app.webhook_deliveries WHERE endpoint_id = $1 AND attempted_at IS NOT NULL",
        [endpoint],
      );
      expect(done).toHaveLength(attempt);
    });
  }
  await sender.stop();
  return hits.count;
};

async function publishOnce(): Promise<Sent> {
  const e = await makeEnv();
  const ws = await newWorkspace();
  const op = await plant(e, { workspace: ws });
  await e.turn();
  return { e, ws, op };
}
const stateOf = async (op: string) =>
  (await admin((client) => client.query("SELECT state FROM app.operations WHERE id = $1", [op]))).rows[0]
    ?.state as string;

describe("a post that was sent", () => {
  it.each([
    ["confirmation read-back", confirmation],
    ["notification fan-out", notificationFanOut],
    ["webhook fan-out", webhookFanOut],
    ["mail sender", mailSender],
    ["team-chat delivery", chatDelivery],
    ["webhook delivery", webhookDelivery],
  ] as const)("is created once after a failing %s", async (_name, failing) => {
    const sent = await publishOnce();
    try {
      expect([sent.e.commits.count, await stateOf(sent.op)]).toEqual([1, "published"]);
      expect(await failing(sent)).toBeGreaterThanOrEqual(2);
      // What the worker would do next: its own loop, then a turn of the publish queue.
      await sent.e.tick();
      await sent.e.turn();
      expect([sent.e.commits.count, await stateOf(sent.op)]).toEqual([1, "published"]);
    } finally {
      await sent.e.close();
    }
  });
});
