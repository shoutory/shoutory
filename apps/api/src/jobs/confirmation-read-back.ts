import type { CallResult } from "@shoutory/core/ledger/dispatch";
import type { AppPool } from "@shoutory/db/pool";
import type {
  AccountAccess,
  AdapterContext,
  AdapterMap,
  ProviderAdapter,
} from "@shoutory/provider-sdk/adapter";
import type { Manifest } from "@shoutory/provider-sdk/manifest";
import type { Registry } from "@shoutory/provider-sdk/registry";
import { z } from "zod";
import type { CredentialService } from "../channels/credentials.js";
import type { Logger } from "../logging/logger.js";
import { accessOf } from "./ledger/account.js";
import { inJob, sqlOf, takeLimits } from "./ledger/held.js";
import type { OutboxHandlers } from "./outbox-relay.js";

export interface ConfirmationOptions {
  readonly pool: AppPool;
  readonly logger: Logger;
  readonly registry: Registry;
  readonly adapters: AdapterMap;
  readonly fetchFor: (manifest: Manifest, instanceHost: string | undefined) => typeof fetch;
  readonly resolveTxt?: AdapterContext["resolveTxt"];
  readonly credentials: CredentialService;
}

const payloadSchema = z.object({ operation_id: z.uuid() });
const candidateSchema = z.object({
  channel_id: z.uuid(),
  provider_id: z.string(),
  external_id: z.string(),
});
type Candidate = z.infer<typeof candidateSchema>;

// A read that gave no answer fails the event so the outbox delivers it again within its cap; no state is invented.
class NoConfirmation extends Error {
  override readonly name = "NoConfirmation";
}

async function candidateOf(
  pool: AppPool,
  workspaceId: string,
  operationId: string,
): Promise<Candidate | undefined> {
  const { rows } = await inJob(pool, workspaceId, (tx) =>
    sqlOf(tx)("SELECT * FROM app.confirmation_candidate($1, $2)", [workspaceId, operationId]),
  );
  return candidateSchema.safeParse(rows[0]).data;
}

interface Ready {
  readonly manifest: Manifest;
  readonly adapter: ProviderAdapter;
  readonly account: AccountAccess;
  readonly instanceHost: string | undefined;
  readonly providerAccountId: string | undefined;
}

async function readyFor(
  options: ConfirmationOptions,
  workspaceId: string,
  candidate: Candidate,
): Promise<Ready | undefined> {
  const manifest = options.registry.manifests.find((one) => one.id === candidate.provider_id);
  if (manifest === undefined || manifest.readBackMode === "E") return undefined;
  const adapter = options.adapters[manifest.id];
  if (adapter === undefined) return undefined;
  const channel = { workspace_id: workspaceId, channel_id: candidate.channel_id };
  const facts = await options.credentials.channelFactsOf(workspaceId, candidate.channel_id);
  const access = await accessOf(options.credentials, channel, facts);
  if (access.kind !== "ok") throw new NoConfirmation(`no usable credential: ${access.kind}`);
  return {
    manifest,
    adapter,
    account: access.account,
    instanceHost: facts.instanceHost,
    providerAccountId: facts.providerAccountId,
  };
}

async function spendLimit(
  options: ConfirmationOptions,
  workspaceId: string,
  ready: Ready,
  signal: AbortSignal,
): Promise<void> {
  const denied = await takeLimits(
    options.pool,
    { workspaceId, manifest: ready.manifest, latenessLeftSeconds: Number.POSITIVE_INFINITY },
    {
      provider_id: ready.manifest.id,
      provider_account_id: ready.providerAccountId ?? null,
      instance_host: ready.instanceHost ?? null,
    },
    "turn",
    () => signal.aborted,
  );
  if (denied !== null && !signal.aborted) throw new NoConfirmation("the provider limit is spent");
}

function contextOf(options: ConfirmationOptions, ready: Ready, signal: AbortSignal): AdapterContext {
  const own = AbortSignal.any([signal, AbortSignal.timeout(ready.manifest.callTimeoutSeconds * 1000)]);
  const send = options.fetchFor(ready.manifest, ready.instanceHost);
  return {
    fetch: (input, init) =>
      send(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, own]) : own }),
    now: () => new Date(),
    resolveTxt: options.resolveTxt,
  };
}

async function recordConfirmed(
  pool: AppPool,
  workspaceId: string,
  operationId: string,
  refs: Record<string, string>,
): Promise<void> {
  await inJob(pool, workspaceId, (tx) =>
    sqlOf(tx)("SELECT * FROM app.record_evidence($1, $2, 'verified', 'read_back', 'post', $3::jsonb)", [
      workspaceId,
      operationId,
      JSON.stringify(refs),
    ]),
  );
}

// The first published operation of an organization is read back once, as evidence on an operation that has already
// published: it is not an attempt and moves no state.
export function confirmationHandler(options: ConfirmationOptions): OutboxHandlers[string] {
  return async (event, signal) => {
    if (event.workspaceId === null) return;
    const workspaceId = event.workspaceId;
    const { operation_id: operationId } = payloadSchema.parse(event.payload);
    const candidate = await candidateOf(options.pool, workspaceId, operationId);
    if (candidate === undefined) return;
    const ready = await readyFor(options, workspaceId, candidate);
    if (ready === undefined) return;
    await spendLimit(options, workspaceId, ready, signal);
    if (signal.aborted) return;
    const result = await ready.adapter.readBack(contextOf(options, ready, signal), {
      externalId: candidate.external_id,
      account: ready.account,
    });
    if (signal.aborted) return;
    const refs = refsOf(result);
    if (refs === undefined) {
      const why = answerOf(result);
      options.logger.warn(
        { provider: ready.manifest.id, operation: operationId, answer: why },
        "the confirmation read-back gave no answer",
      );
      throw new NoConfirmation(`the confirmation read-back gave no answer: ${why}`);
    }
    await recordConfirmed(options.pool, workspaceId, operationId, refs);
  };
}

const answerOf = (result: CallResult): string =>
  result.errorClass ?? (result.httpStatus === undefined ? "absent" : String(result.httpStatus));

function refsOf(result: CallResult): Record<string, string> | undefined {
  if (!result.ok || result.externalId === undefined) return undefined;
  return {
    source: "adapter",
    external_id: result.externalId,
    ...(result.permalink === undefined ? {} : { permalink: result.permalink }),
  };
}
