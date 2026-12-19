import type { TenantTx } from "@shoutory/db/context";
import { z } from "zod";
import { Refusal } from "../../src/errors/refusal.js";
import type { RouteRegister } from "../../src/routes/define-route.js";
import { WS_TEMPLATE } from "./public-fixture-routes.js";

// Effect routes for the idempotency tests, registered only in a test app. Each effect is one row of `idem_effects`, so
// a rollback is seen in the table and not in a counter.
export const IDEM = `${WS_TEMPLATE}/idem`;
export const TABLE_SQL = `CREATE TABLE public.idem_effects (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), workspace_id uuid NOT NULL, title text NOT NULL);
  GRANT ALL ON public.idem_effects TO shoutory_app`;

/** What the next call of a route does; a test sets it before the call and clears it after. */
export const behaviour: {
  refuse: boolean;
  big: boolean;
  hold: Promise<void> | undefined;
  held: (() => void) | undefined;
  /** What the split route does: refuse in its first call, refuse after its first committed, or fail its marked call. */
  split: "none" | "first" | "second" | "deadlock";
} = { refuse: false, big: false, hold: undefined, held: undefined, split: "none" };

/** A column the handler leaves in its result and the output schema must drop. */
export const LEAK = "planted-column-for-idempotency-1";

const params = z.strictObject({ workspace_id: z.uuid() });
const body = z.strictObject({ title: z.string().min(1).max(40), weight: z.number().optional() });
const output = z.object({ id: z.string(), title: z.string() });
const EDIT = { workspace: "workspace_id", permission: "posts.edit" } as const;

interface Call {
  readonly tx: TenantTx;
  readonly params: { workspace_id: string };
  readonly body: { title: string };
}

async function insert({ tx, params: p, body: b }: Call): Promise<{ id: string; title: string }> {
  const made = await tx.query<{ id: string }>(
    "INSERT INTO public.idem_effects (workspace_id, title) VALUES ($1, $2) RETURNING id",
    [p.workspace_id, b.title],
  );
  return { id: made.rows[0]?.id as string, title: b.title };
}

async function createItem(call: Call): Promise<Record<string, string>> {
  const made = await insert(call);
  if (behaviour.refuse) throw new Refusal("conflict", "the fixture refuses after its effect");
  const hold = behaviour.hold;
  if (hold) {
    behaviour.hold = undefined;
    behaviour.held?.();
    await hold;
  }
  return { ...made, title: behaviour.big ? "x".repeat(70_000) : made.title, password_hash: LEAK };
}

export function registerIdempotentRoutes(register: RouteRegister): void {
  registerSession(register);
  registerOther(register);
}

function registerSession({ defineRoute }: RouteRegister): void {
  defineRoute({
    method: "post",
    path: `${IDEM}/items`,
    policy: "session",
    access: EDIT,
    params,
    body,
    publicApi: true,
    idempotent: "store",
    status: 201,
    output,
    handler: ({ tx, params: p, body: b }) => createItem({ tx, params: p, body: b }),
  });
  defineRoute({
    method: "post",
    path: `${IDEM}/items/{item_id}/touch`,
    policy: "session",
    access: EDIT,
    params: z.strictObject({ workspace_id: z.uuid(), item_id: z.uuid() }),
    body,
    publicApi: true,
    idempotent: "store",
    status: 201,
    output,
    handler: ({ tx, params: p, body: b }) => createItem({ tx, params: p, body: b }),
  });
}

function registerOther({ defineRoute }: RouteRegister): void {
  defineRoute({
    method: "post",
    path: `${IDEM}/keyed-items`,
    policy: "bearer",
    access: EDIT,
    scope: "posts:create",
    params,
    body,
    publicApi: true,
    idempotent: "store",
    status: 201,
    output,
    handler: ({ tx, params: p, body: b }) => createItem({ tx, params: p, body: b }),
  });
  defineRoute({
    method: "post",
    path: `${IDEM}/empty`,
    policy: "session",
    access: EDIT,
    params,
    body,
    idempotent: "store",
    handler: async ({ tx, params: p, body: b }) => {
      await insert({ tx, params: p, body: b });
      return new Response(null, { status: 204 });
    },
  });
  defineRoute({
    method: "post",
    path: `${IDEM}/split`,
    policy: "session",
    access: { ...EDIT, split: true },
    params,
    body,
    idempotent: "store",
    status: 201,
    handler: async ({ scoped, params: p, body: b }) => {
      const write = (tx: TenantTx) => insert({ tx, params: p, body: b });
      if (behaviour.split === "first") {
        await scoped(true, async (tx) => {
          await write(tx);
          throw new Refusal("conflict", "the first call refuses");
        });
      }
      if (behaviour.split === "deadlock") {
        return scoped(
          true,
          () => Promise.reject(Object.assign(new Error("deadlock detected"), { code: "40P01" })),
          { answer: true },
        );
      }
      await scoped(true, write);
      if (behaviour.split === "second") throw new Refusal("conflict", "the second call refuses");
      return scoped(true, write, { answer: true });
    },
  });
}
