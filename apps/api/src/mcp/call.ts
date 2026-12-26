import { createHash } from "node:crypto";
import type { Permission } from "@shoutory/core/authz";
import type { AuthorizedScope } from "@shoutory/core/authz/scope";
import type { Scope } from "@shoutory/core/authz/scopes";
import type { TenantTx } from "@shoutory/db/context";
import { withKeyScope } from "@shoutory/db/context/scope";
import type { Context } from "hono";
import type { ResolvedKey } from "../auth/api-key.js";
import type { Door, GrantedWorkspace } from "../auth/oauth-provider/verify.js";
import { Refusal } from "../errors/refusal.js";
import type { AppEnv, Endpoint, RouteAnswer, RouteCall } from "../routes/define-route.js";
import { definerRefusal } from "../routes/definer-refusal.js";
import type { Providers } from "../routes/posts/resolve.js";
import type { LinkDeps } from "../routes/posts/short-links.js";
import { type ErrorCode, notFound, ToolFailure, WORKSPACE_NEXT } from "./result.js";

export interface McpDeps {
  readonly providers: Providers;
  /** The most bytes one workspace may store; null is no cap. */
  readonly mediaCap: number | null;
  /** The shortener of a workspace that has one, absent when the server runs without one. */
  readonly links: LinkDeps | undefined;
  /** The keyed digest an audit row keeps of the caller's address. */
  readonly ipHmac: (address: string) => Buffer;
  readonly now: () => Date;
  /** False when the server runs without the import of media from an address. */
  readonly imports: boolean;
  /** The origins of this server and of its storage, whose files are named by id and never fetched. */
  readonly ownOrigins: readonly string[];
  /** How long one tool may take; absent, the server's own length. */
  readonly mcpDeadlineMs?: number | undefined;
}

const REFUSAL_CODE: Readonly<Record<string, ErrorCode>> = {
  validation_failed: "validation_failed",
  not_found: "not_found",
  forbidden: "forbidden",
  conflict: "conflict",
  limit_reached: "conflict",
  unprocessable_content: "unprocessable",
  precondition_failed: "stale_version",
  precondition_required: "stale_version",
  unauthenticated: "unauthenticated",
  api_key_revoked: "unauthenticated",
  api_key_expired: "unauthenticated",
  service_unavailable: "unavailable",
};

/** A refusal of this server, as the tool failure it is; one the tool cannot name is rethrown as it is. */
export function failureOfRefusal(error: Refusal): ToolFailure {
  if (error.code === "too_many_requests") {
    return new ToolFailure(
      "rate_limited",
      "This connection has used its allowance for now.",
      "Wait the number of seconds given and call again.",
      error.retryAfterSeconds ?? 5,
    );
  }
  const code = REFUSAL_CODE[error.code];
  if (code === undefined) throw error;
  if (code === "not_found") return notFound();
  const next =
    code === "unauthenticated"
      ? "Authorize this connection again."
      : "Change the request as the message says, or ask a workspace admin.";
  return new ToolFailure(code, error.message, next);
}

const FINAL_OUTCOMES: ReadonlySet<unknown> = new Set(["drafted", "scheduled", "waiting_for_approval"]);
const isFinal = (answer: Record<string, unknown>): boolean =>
  FINAL_OUTCOMES.has(answer.outcome) && answer.reason === undefined;

interface Begun {
  readonly outcome: "started" | "replay" | "in_flight" | "mismatch" | "consumed";
  readonly holder: string | null;
  readonly response_body: Record<string, unknown> | null;
}

/** One MCP request: who is calling, what it ran, and the workspace it reached. */
export class Call {
  tool: string | undefined;
  workspaceId: string | undefined;
  /** Set when a scope is missing: the request is then answered 403 with a challenge naming it. */
  missing: Scope | undefined;

  constructor(
    readonly c: Context<AppEnv>,
    readonly endpoint: Endpoint,
    readonly door: Door,
    readonly deps: McpDeps,
  ) {}

  #granted: Promise<GrantedWorkspace[]> | undefined;
  /** A tool asked for a bucket, taken or refused. */
  #asked = false;
  readonly #spent = new Set<string>();
  readonly #creators = new Set<string>();

  /** The workspaces the credential reaches, each with the key that acts there. */
  granted(): Promise<GrantedWorkspace[]> {
    this.#granted ??= this.endpoint.door.workspacesOf(this.door);
    return this.#granted;
  }

  /** The key that acts in a workspace; a workspace outside the grant is not found. */
  async keyFor(workspaceId: string): Promise<ResolvedKey> {
    const reach = (await this.granted()).find((g) => g.workspaceId === workspaceId.toLowerCase());
    if (!reach) throw notFound(WORKSPACE_NEXT);
    await this.spend(reach.key);
    // The request is logged against the workspace of a tool that names one; search and fetch name none.
    this.workspaceId = reach.workspaceId;
    // The mark is for the person to read; the call does not depend on it.
    await this.endpoint.door.markUsed(this.door, reach.workspaceId).catch((error: unknown) => {
      this.endpoint.logger.warn({ err: error }, "the last use of a connected app could not be written");
    });
    return reach.key;
  }

  /** Refuses a call the key's scopes do not cover; the request is then answered 403 with the scope in the challenge. */
  need(key: ResolvedKey, scope: Scope): void {
    if (key.scopes.includes(scope)) return;
    throw this.lacking(scope);
  }

  private lacking(scope: Scope): ToolFailure {
    this.missing = scope;
    return new ToolFailure(
      "forbidden",
      `This connection was not granted the ${scope} scope.`,
      "Authorize again with that scope, or use a key that has it.",
    );
  }

  /** The workspaces whose key holds the scope, for a tool that names no workspace. */
  async reaching(scope: Scope): Promise<GrantedWorkspace[]> {
    const held = (await this.granted()).filter((grant) => grant.key.scopes.includes(scope));
    if (held.length === 0) throw this.lacking(scope);
    return held;
  }

  /** A request whose call took no bucket takes what a route that names no workspace takes. */
  async spendIfNothingSpent(): Promise<void> {
    if (this.#asked) return;
    const key = this.door.kind === "api_key" ? this.door.key : (await this.granted())[0]?.key;
    await this.endpoint.spendReach(this.c, this.door, key);
  }

  /** Takes the key's bucket once for the whole call; the routes the call runs do not take it again. */
  async spend(key: ResolvedKey): Promise<void> {
    this.#asked = true;
    if (this.#spent.has(key.keyId)) return;
    try {
      await this.endpoint.spend(this.c, key, !this.#creators.has(key.creatorId));
    } catch (error) {
      if (error instanceof Refusal) throw failureOfRefusal(error);
      throw error;
    }
    this.#spent.add(key.keyId);
    this.#creators.add(key.creatorId);
  }

  /** Runs a route of this server as the key and answers what the route answered. */
  rest(key: ResolvedKey, request: RouteCall): Promise<RouteAnswer> {
    return this.endpoint.call(this.c, key, request);
  }

  /** One transaction in a workspace, as the key; a denial is the one not_found of an unreachable workspace. */
  async scoped<T>(
    key: ResolvedKey,
    workspaceId: string,
    request: { write: boolean; permission?: Permission },
    run: (tx: TenantTx, scope: AuthorizedScope) => Promise<T>,
  ): Promise<T> {
    const outcome = await withKeyScope(
      this.endpoint.pool,
      key,
      {
        target: workspaceId,
        write: request.write,
        ...(request.permission ? { permission: request.permission } : {}),
      },
      async (tx, scope) => {
        try {
          return await run(tx, scope);
        } catch (error) {
          throw definerRefusal(error) ?? error;
        }
      },
    ).catch((error: unknown) => {
      if (error instanceof Refusal) throw failureOfRefusal(error);
      throw error;
    });
    if (outcome.ok) return outcome.value;
    if (outcome.denial === "not_found" || outcome.denial === "invalid") throw notFound();
    if (outcome.denial === "forbidden") {
      throw new ToolFailure(
        "forbidden",
        "The person behind this connection no longer has a role that allows this.",
        "Ask a workspace admin for access.",
      );
    }
    throw new ToolFailure(
      "conflict",
      "The workspace is archived or being deleted.",
      "Use another workspace, or ask the owner.",
    );
  }

  private begin(key: ResolvedKey, workspaceId: string, name: string, hash: Buffer): Promise<Begun> {
    return this.scoped(key, workspaceId, { write: true, permission: "posts.edit" }, async (tx) => {
      const found = await tx.query<Begun>("SELECT * FROM app.idem_begin($1, $2, $3)", [
        workspaceId,
        name,
        hash,
      ]);
      return found.rows[0] as Begun;
    });
  }

  private finish(
    key: ResolvedKey,
    workspaceId: string,
    name: string,
    hash: Buffer,
    holder: string | null,
    body: unknown,
  ): Promise<void> {
    return this.scoped(key, workspaceId, { write: true, permission: "posts.edit" }, async (tx) => {
      await tx.query("SELECT app.idem_finish($1, $2, $3, $4, 200, $5::jsonb, '{}'::jsonb)", [
        workspaceId,
        name,
        hash,
        holder,
        JSON.stringify(body),
      ]);
    });
  }

  private release(key: ResolvedKey, workspaceId: string, name: string, holder: string | null): Promise<void> {
    return this.scoped(key, workspaceId, { write: true, permission: "posts.edit" }, async (tx) => {
      await tx.query("SELECT app.idem_release($1, $2, $3)", [workspaceId, name, holder]);
    });
  }

  /**
   * Runs `make` once for a name and an input. A repeat with the same input answers the stored answer; the same name
   * with other input is refused. `fallback` marks a name derived from the content: another call key that arrives with
   * the same content is answered the first answer and says so.
   */
  async once(
    key: ResolvedKey,
    workspaceId: string,
    spec: {
      name: string;
      input: string;
      callKey: string;
      fallback: boolean;
      /** Which answers are stored for replay; by default only a final one. */
      keep?: (made: Record<string, unknown>) => boolean;
    },
    make: () => Promise<Record<string, unknown>>,
  ): Promise<Record<string, unknown>> {
    const hash = createHash("sha256").update(spec.input).digest();
    const begun = await this.begin(key, workspaceId, spec.name, hash);
    if (begun.outcome === "replay" && begun.response_body !== null) {
      const { by_key: by, ...stored } = begun.response_body;
      return spec.fallback && by !== spec.callKey ? { ...stored, deduplicated: true } : stored;
    }
    if (begun.outcome === "mismatch") {
      throw new ToolFailure(
        "validation_failed",
        "This idempotency_key was already used with different input.",
        "Use a new idempotency_key for a different request.",
      );
    }
    if (begun.outcome !== "started") {
      throw new ToolFailure(
        "conflict",
        "The same request is still being handled.",
        "Wait a moment, then call again with the same idempotency_key.",
      );
    }
    try {
      const made = await make();
      // Only a final answer is kept for replay; a refused or partial one frees its name, so a retry runs again.
      if ((spec.keep ?? isFinal)(made)) {
        await this.finish(key, workspaceId, spec.name, hash, begun.holder, { ...made, by_key: spec.callKey });
      } else {
        await this.release(key, workspaceId, spec.name, begun.holder);
      }
      return made;
    } catch (error) {
      await this.release(key, workspaceId, spec.name, begun.holder).catch((releaseError: unknown) => {
        this.endpoint.logger.warn(
          { err: releaseError },
          "an idempotency key could not be released; it ends with its lease",
        );
      });
      throw error;
    }
  }
}
