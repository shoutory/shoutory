import type { AuditKeys } from "@shoutory/core/audit/signing";
import type { StorageDriver } from "@shoutory/core/storage";
import { z } from "zod";
import { AuditVerifyRefusal, type DayAnswer, judgeDays, readDayFacts } from "../../audit/verify.js";
import { Refusal } from "../../errors/refusal.js";
import { type App, defineRoute } from "../../http/define-route.js";

export interface VerifyRouteDeps {
  readonly storage: StorageDriver;
  readonly keys: AuditKeys;
  readonly now: () => number;
}

const params = z.strictObject({ workspace_id: z.uuid().transform((id) => id.toLowerCase()) });
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const query = z.strictObject({ from: day, to: day });

const asRefusal = (error: unknown): unknown =>
  error instanceof AuditVerifyRefusal
    ? new Refusal("validation_failed", error.message, { details: { reason: error.code } })
    : error;

const present = ({ day: when, state, firstBrokenId }: DayAnswer) => ({
  day: when,
  state,
  ...(firstBrokenId === undefined ? {} : { first_broken_id: firstBrokenId }),
});

// Reading is a verification, not a change: no step-up and no audit row. The database is read in one short transaction
// and the objects outside it afterwards.
export function registerAuditVerify(app: App, deps: VerifyRouteDeps): void {
  defineRoute(app, {
    method: "get",
    path: "/api/v1/workspaces/{workspace_id}/audit-verify",
    policy: "session",
    access: { workspace: "workspace_id", permission: "audit.read", split: true },
    params,
    query,
    handler: async ({ scoped, params: path, query: range }) => {
      const now = new Date(deps.now());
      try {
        const facts = await scoped(false, (tx, scope) =>
          readDayFacts(tx, scope.workspaceId, range.from, range.to, now),
        );
        const judged = await judgeDays(
          { workspaceId: path.workspace_id, storage: deps.storage, keys: deps.keys, now },
          facts,
        );
        return judged.map(present);
      } catch (error) {
        throw asRefusal(error);
      }
    },
  });
}
