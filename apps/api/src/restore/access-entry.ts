import { AUDIT_ACCESS, type ReplayedAction } from "@shoutory/core/audit/access";
import { AUDIT_ACTIONS, type AuditAction } from "@shoutory/core/audit/actions";
import type { SealedSecret } from "@shoutory/core/crypto";
import { pepperDigest, pepperVersion } from "@shoutory/core/crypto/digest";
import { z } from "zod";

// An act that took access away, as it is kept outside the backups. It names no address and no account: a person is
// their keyed digest.
export const ACCESS_FOLDER = "access-ledger/";

// What an entry keeps of its audit row's details. An act that is replayed and has no line here does not compile.
const KEPT: Record<ReplayedAction, readonly string[]> = {
  "agent_policy.saved": [],
  "api_key.reassigned": [],
  "api_key.revoked": [],
  "auth.account_handover": [],
  "auth.email_change": [],
  "auth.factor_change": [],
  "auth.password_change": [],
  "auth.recovery_codes_change": [],
  "auth.social_unlink": ["provider"],
  "channel.disconnected": [],
  "member.approval_requirement_changed": ["to"],
  "member.left": [],
  "member.removed": [],
  "member.role_changed": ["to"],
  "notification.target_deleted": [],
  "notification.target_rotated": [],
  "oauth.client_deleted": [],
  "oauth.grant_revoked": [],
  "oauth.grant_scopes_changed": ["to"],
  "organization.deletion_requested": ["since"],
  "organization.deletion_restored": [],
  "organization.member_removed": [],
  "portal.contact_disabled": [],
  "portal.contact_enabled": [],
  "portal.handed_links_off": [],
  "role.updated": ["removed"],
  "sso.break_glass_set": ["on"],
  "sso.enforcement_changed": ["enforced"],
  "user.reinstated": [],
  "user.suspended": [],
  "webhook_endpoint.changed": [],
  "webhook_endpoint.disabled": [],
  "webhook_endpoint.reenabled": [],
  "webhook_endpoint.secret_rotated": [],
  "workspace.archived": [],
  "workspace.deletion_requested": ["since"],
  "workspace.deletion_restored": [],
  "workspace.owner_transferred": [],
  "workspace.restored": [],
};

const isReplayed = (action: AuditAction): action is ReplayedAction => AUDIT_ACCESS[action] === "replay";

export const accessEntrySchema = z.strictObject({
  id: z.uuid(),
  action: z.enum(AUDIT_ACTIONS),
  at: z.iso.datetime(),
  organization_id: z.uuid().nullable(),
  workspace_id: z.uuid().nullable(),
  kind: z.string().max(64),
  target: z.string().max(256).nullable(),
  person: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .nullable(),
  pepper_version: z.string().regex(/^[0-9a-f]{8}$/),
  data: z.record(z.string(), z.union([z.string(), z.boolean(), z.array(z.string())])),
  digest: z.string().regex(/^[0-9a-f]{64}$/),
});
export type AccessEntry = z.infer<typeof accessEntrySchema>;
type Content = Omit<AccessEntry, "digest">;

// The fields in one order, whatever order the object holds them in.
function contentOf(entry: Content): string {
  const names = Object.keys(entry.data).sort();
  return JSON.stringify([
    entry.id,
    entry.action,
    entry.at,
    entry.organization_id,
    entry.workspace_id,
    entry.kind,
    entry.target,
    entry.person,
    entry.pepper_version,
    names.map((name) => [name, entry.data[name]]),
  ]);
}

const digestOf = (entry: Content, pepper: SealedSecret): string =>
  pepperDigest(pepper, "access_entry", contentOf(entry));

/** The facts of one audit row, as the database gives them. */
export interface AuditFacts {
  readonly at: Date;
  readonly action: string;
  readonly organization_id: string | null;
  readonly workspace_id: string | null;
  readonly resource_kind: string | null;
  readonly resource_id: string | null;
  readonly metadata: Readonly<Record<string, unknown>>;
}

const namesPerson = (kind: string | null): boolean => kind === "member" || kind === "user";

function personOf(action: AuditAction, facts: AuditFacts): string | null {
  if (action === "api_key.reassigned") return z.uuid().parse(facts.metadata.to);
  return namesPerson(facts.resource_kind) ? facts.resource_id : null;
}

function keptData(action: AuditAction, metadata: AuditFacts["metadata"]): Record<string, unknown> {
  const names = isReplayed(action) ? KEPT[action] : [];
  return Object.fromEntries(names.filter((name) => name in metadata).map((name) => [name, metadata[name]]));
}

export function accessEntry(id: string, facts: AuditFacts, pepper: SealedSecret): AccessEntry {
  const action = z.enum(AUDIT_ACTIONS).parse(facts.action);
  const person = personOf(action, facts);
  const content = accessEntrySchema.omit({ digest: true }).parse({
    id,
    action,
    at: facts.at.toISOString(),
    organization_id: facts.organization_id,
    workspace_id: facts.workspace_id,
    kind: facts.resource_kind ?? "",
    target: namesPerson(facts.resource_kind) ? null : facts.resource_id,
    person: person === null ? null : pepperDigest(pepper, "access_person", person),
    pepper_version: pepperVersion(pepper),
    data: keptData(action, facts.metadata),
  });
  return { ...content, digest: digestOf(content, pepper) };
}

/** Whether an entry is as it was written under this pepper, and lies under its own key. */
export const isAsWritten = (entry: AccessEntry, key: string, pepper: SealedSecret): boolean =>
  accessKey(entry) === key && digestOf(entry, pepper) === entry.digest;

/** The keys sort in the order the acts happened. */
export const accessKey = (entry: Pick<AccessEntry, "id" | "at">): string =>
  `${ACCESS_FOLDER}${Date.parse(entry.at)}-${entry.id}.json`;

const KEY = /^access-ledger\/(\d+)-([0-9a-f-]{36})\.json$/;

export function writtenAt(key: string): number | undefined {
  const found = KEY.exec(key)?.[1];
  return found === undefined ? undefined : Number(found);
}

/** The act a key holds, so that an object already known is never read. */
export const entryId = (key: string): string | undefined => KEY.exec(key)?.[2];
