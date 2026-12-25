import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  customType,
  date,
  doublePrecision,
  integer,
  interval,
  jsonb,
  pgSchema,
  primaryKey,
  smallint,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";

// The migration files are the source of truth for the database; a test compares this file with the migrated catalog.
export const app = pgSchema("app");
export const auth = pgSchema("auth");

const id = () => uuid("id").primaryKey().default(sql`uuidv7()`);
const stamp = (name: string) => timestamp(name, { withTimezone: true });

export const schemaMigrations = app.table("schema_migrations", {
  name: text("name").primaryKey(),
  checksum: text("checksum").notNull(),
  appliedAt: stamp("applied_at").notNull().defaultNow(),
});

// The authentication library's tables, reached only through the auth role.
export const authUser = auth.table("user", {
  id: id(),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  emailVerified: boolean("email_verified").notNull().default(false),
  image: text("image"),
  createdAt: stamp("created_at").notNull().defaultNow(),
  updatedAt: stamp("updated_at").notNull().defaultNow(),
  twoFactorEnabled: boolean("two_factor_enabled").default(false),
  suspendedAt: stamp("suspended_at"),
  lastSignInAt: stamp("last_sign_in_at"),
  knownBrowserEpoch: integer("known_browser_epoch").notNull().default(0),
});

const userId = () =>
  uuid("user_id")
    .notNull()
    .references(() => authUser.id, { onDelete: "cascade" });

export const authSession = auth.table("session", {
  id: id(),
  expiresAt: stamp("expires_at").notNull(),
  token: text("token").notNull().unique(),
  createdAt: stamp("created_at").notNull().defaultNow(),
  updatedAt: stamp("updated_at").notNull().defaultNow(),
  ipHmac: text("ip_hmac"),
  userAgent: text("user_agent"),
  userId: userId(),
});

export const authAccount = auth.table("account", {
  id: id(),
  accountId: text("account_id").notNull(),
  providerId: text("provider_id").notNull(),
  userId: userId(),
  accessToken: text("access_token"),
  refreshToken: text("refresh_token"),
  idToken: text("id_token"),
  accessTokenExpiresAt: stamp("access_token_expires_at"),
  refreshTokenExpiresAt: stamp("refresh_token_expires_at"),
  scope: text("scope"),
  password: text("password"),
  createdAt: stamp("created_at").notNull().defaultNow(),
  updatedAt: stamp("updated_at").notNull().defaultNow(),
});

export const authVerification = auth.table("verification", {
  id: id(),
  identifier: text("identifier").notNull(),
  value: text("value").notNull(),
  expiresAt: stamp("expires_at").notNull(),
  createdAt: stamp("created_at").notNull().defaultNow(),
  updatedAt: stamp("updated_at").notNull().defaultNow(),
});

export const authTwoFactor = auth.table("two_factor", {
  id: id(),
  secret: text("secret").notNull(),
  backupCodes: text("backup_codes").notNull(),
  userId: userId(),
  verified: boolean("verified"),
  failedVerificationCount: integer("failed_verification_count").default(0),
  lockedUntil: stamp("locked_until"),
});

// The OAuth provider plugin's tables; the property names are the plugin's field names.
export const authOauthClient = auth.table("oauth_client", {
  id: id(),
  clientId: text("client_id").notNull().unique(),
  clientSecret: text("client_secret"),
  clientDiscoveryId: text("client_discovery_id"),
  disabled: boolean("disabled").default(false),
  skipConsent: boolean("skip_consent"),
  enableEndSession: boolean("enable_end_session"),
  subjectType: text("subject_type"),
  scopes: text("scopes").array(),
  clientCredentialsScopes: text("client_credentials_scopes").array(),
  userId: uuid("user_id").references(() => authUser.id, { onDelete: "set null" }),
  createdAt: stamp("created_at").notNull().defaultNow(),
  updatedAt: stamp("updated_at").defaultNow(),
  name: text("name"),
  uri: text("uri"),
  icon: text("icon"),
  contacts: text("contacts").array(),
  tos: text("tos"),
  policy: text("policy"),
  softwareId: text("software_id"),
  softwareVersion: text("software_version"),
  softwareStatement: text("software_statement"),
  redirectUris: text("redirect_uris").array().notNull(),
  postLogoutRedirectUris: text("post_logout_redirect_uris").array(),
  backchannelLogoutUri: text("backchannel_logout_uri"),
  backchannelLogoutSessionRequired: boolean("backchannel_logout_session_required"),
  tokenEndpointAuthMethod: text("token_endpoint_auth_method"),
  applicationType: text("application_type"),
  jwks: text("jwks"),
  jwksUri: text("jwks_uri"),
  grantTypes: text("grant_types").array(),
  responseTypes: text("response_types").array(),
  requirePKCE: boolean("require_pkce"),
  dpopBoundAccessTokens: boolean("dpop_bound_access_tokens").default(false),
  referenceId: text("reference_id"),
  metadata: jsonb("metadata"),
  registrationKind: text("registration_kind").notNull().default("dcr"),
});

export const authOauthResource = auth.table("oauth_resource", {
  id: id(),
  identifier: text("identifier").notNull().unique(),
  name: text("name").notNull(),
  accessTokenTtl: integer("access_token_ttl"),
  refreshTokenTtl: integer("refresh_token_ttl"),
  signingAlgorithm: text("signing_algorithm"),
  signingKeyId: text("signing_key_id"),
  allowedScopes: text("allowed_scopes").array(),
  customClaims: jsonb("custom_claims"),
  dpopBoundAccessTokensRequired: boolean("dpop_bound_access_tokens_required").default(false),
  disabled: boolean("disabled").default(false),
  createdAt: stamp("created_at").defaultNow(),
  updatedAt: stamp("updated_at").defaultNow(),
  policyVersion: integer("policy_version").default(1),
  metadata: jsonb("metadata"),
});

export const authOauthClientResource = auth.table("oauth_client_resource", {
  id: id(),
  clientId: text("client_id").notNull(),
  resourceId: text("resource_id").notNull(),
  metadata: jsonb("metadata"),
  createdAt: stamp("created_at").defaultNow(),
});

export const authOauthRefreshToken = auth.table("oauth_refresh_token", {
  id: id(),
  token: text("token").notNull().unique(),
  clientId: text("client_id").notNull(),
  sessionId: uuid("session_id"),
  userId: userId(),
  referenceId: text("reference_id"),
  authorizationCodeId: text("authorization_code_id"),
  resources: text("resources").array(),
  requestedUserInfoClaims: text("requested_user_info_claims").array(),
  expiresAt: stamp("expires_at"),
  createdAt: stamp("created_at").defaultNow(),
  revoked: stamp("revoked"),
  rotatedAt: stamp("rotated_at"),
  rotationReplayResponse: text("rotation_replay_response"),
  rotationReplayExpiresAt: stamp("rotation_replay_expires_at"),
  authTime: stamp("auth_time"),
  confirmation: jsonb("confirmation"),
  scopes: text("scopes").array().notNull(),
});

export const authOauthAccessToken = auth.table("oauth_access_token", {
  id: id(),
  token: text("token").unique(),
  clientId: text("client_id").notNull(),
  sessionId: uuid("session_id"),
  userId: uuid("user_id").references(() => authUser.id, { onDelete: "cascade" }),
  referenceId: text("reference_id"),
  authorizationCodeId: text("authorization_code_id"),
  resources: text("resources").array(),
  requestedUserInfoClaims: text("requested_user_info_claims").array(),
  refreshId: uuid("refresh_id"),
  expiresAt: stamp("expires_at"),
  createdAt: stamp("created_at").defaultNow(),
  revoked: stamp("revoked"),
  confirmation: jsonb("confirmation"),
  scopes: text("scopes").array().notNull(),
});

export const authDeviceCode = auth.table("device_code", {
  id: id(),
  deviceCode: text("device_code").notNull().unique(),
  userCode: text("user_code").notNull().unique(),
  userId: uuid("user_id").references(() => authUser.id, { onDelete: "cascade" }),
  expiresAt: stamp("expires_at").notNull(),
  status: text("status").notNull(),
  lastPolledAt: stamp("last_polled_at"),
  pollingInterval: integer("polling_interval"),
  clientId: text("client_id"),
  scope: text("scope"),
  oauthClientId: text("oauth_client_id"),
  resources: text("resources").array(),
  requestAddress: text("request_address"),
  createdAt: stamp("created_at").notNull().defaultNow(),
});

export const authOauthConsent = auth.table("oauth_consent", {
  id: id(),
  clientId: text("client_id").notNull(),
  userId: uuid("user_id").references(() => authUser.id, { onDelete: "cascade" }),
  referenceId: text("reference_id"),
  resources: text("resources").array(),
  requestedUserInfoClaims: text("requested_user_info_claims").array(),
  scopes: text("scopes").array().notNull(),
  createdAt: stamp("created_at").defaultNow(),
  updatedAt: stamp("updated_at").defaultNow(),
});

// Written only through definer functions.
export const rateBuckets = app.table(
  "rate_buckets",
  {
    scope: text("scope").notNull(),
    key: text("key").notNull(),
    tokens: doublePrecision("tokens").notNull(),
    refilledAt: stamp("refilled_at").notNull().default(sql`clock_timestamp()`),
    pausedUntil: stamp("paused_until"),
    pauseReason: text("pause_reason"),
  },
  (table) => [primaryKey({ columns: [table.scope, table.key] })],
);

export const sessionStepUps = app.table("session_step_ups", {
  sessionId: uuid("session_id").notNull(),
  userId: userId(),
  method: text("method").notNull(),
  at: stamp("at").notNull().default(sql`clock_timestamp()`),
});

export const userProfiles = app.table("user_profiles", {
  userId: uuid("user_id")
    .primaryKey()
    .references(() => authUser.id, { onDelete: "cascade" }),
  lastWorkspaceId: uuid("last_workspace_id"),
  passwordRecheckAt: stamp("password_recheck_at"),
  avatarAt: stamp("avatar_at"),
  locale: text("locale"),
  joinedByLinkAt: stamp("joined_by_link_at"),
});

const xid8 = customType<{ data: string }>({ dataType: () => "xid8" });

// Written only by definers. A notification of a request-side event names the outbox row it came from, once for each
// person; `xid` is the transaction that wrote it, which is how the live stream finds it.
export const notifications = app.table("notifications", {
  id: id(),
  workspaceId: uuid("workspace_id")
    .notNull()
    .references(() => workspaces.id, { onDelete: "cascade" }),
  userId: userId(),
  kind: text("kind").notNull(),
  subjectId: uuid("subject_id").notNull(),
  level: text("level").notNull(),
  vars: jsonb("vars").notNull().default({}),
  createdAt: stamp("created_at").notNull().default(sql`clock_timestamp()`),
  readAt: stamp("read_at"),
  sourceOutboxId: uuid("source_outbox_id"),
  xid: xid8("xid"),
  inApp: boolean("in_app").notNull().default(true),
});

// The sealed fields of a stored secret are raw bytes; Drizzle has no bytea builder at the pin.
const bytea = customType<{ data: Buffer }>({ dataType: () => "bytea" });

// Written and read only through definer functions. The sealed link columns are NULL after send.
export const emailOutbox = app.table("email_outbox", {
  id: uuid("id").primaryKey(),
  workspaceId: uuid("workspace_id"),
  recipient: text("recipient").notNull(),
  template: text("template").notNull(),
  locale: text("locale").notNull(),
  vars: jsonb("vars").notNull(),
  state: text("state").notNull().default("pending"),
  attempts: integer("attempts").notNull().default(0),
  nextAttemptAt: stamp("next_attempt_at").notNull().default(sql`clock_timestamp()`),
  createdAt: stamp("created_at").notNull().default(sql`clock_timestamp()`),
  linkCiphertext: bytea("link_ciphertext"),
  linkIv: bytea("link_iv"),
  linkAuthTag: bytea("link_auth_tag"),
  linkWrapIv: bytea("link_wrap_iv"),
  linkWrapTag: bytea("link_wrap_tag"),
  linkWrappedDek: bytea("link_wrapped_dek"),
  linkKeyId: text("link_key_id"),
  linkFormatVersion: integer("link_format_version"),
  linkGeneration: integer("link_generation"),
  linkDigest: text("link_digest"),
  claimedUntil: stamp("claimed_until"),
  priority: smallint("priority").notNull().default(0),
  maxAttempts: smallint("max_attempts").notNull().default(5),
});

export const instanceAdmins = app.table("instance_admins", {
  userId: uuid("user_id")
    .primaryKey()
    .references(() => authUser.id, { onDelete: "cascade" }),
  grantedBy: uuid("granted_by"),
});

export const adminLinks = app.table("admin_links", {
  tokenDigest: text("token_digest").primaryKey(),
  userId: uuid("user_id").references(() => authUser.id, { onDelete: "cascade" }),
  expiresAt: stamp("expires_at").notNull(),
  claimedUntil: stamp("claimed_until"),
  kind: text("kind").notNull().default("admin"),
  madeBy: uuid("made_by").references(() => authUser.id, { onDelete: "cascade" }),
});

// The runtime role reads these tables; organization and membership writes come from definer functions.
export const organizations = app.table("organizations", {
  id: id(),
  name: text("name").notNull(),
  slug: text("slug").notNull().unique(),
  type: text("type").notNull(),
  region: text("region").notNull().default("default"),
  deletionRequestedAt: stamp("deletion_requested_at"),
  auditRetentionFloorMonths: integer("audit_retention_floor_months").notNull().default(12),
  ssoSessionMaxHours: integer("sso_session_max_hours").notNull().default(12),
});

export const organizationMembers = app.table(
  "organization_members",
  {
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    userId: userId(),
    orgRole: text("org_role").notNull(),
    orgRoleManual: boolean("org_role_manual").notNull().default(false),
    breakGlass: boolean("break_glass").notNull().default(false),
  },
  (table) => [primaryKey({ columns: [table.organizationId, table.userId] })],
);

export const organizationInvitations = app.table("organization_invitations", {
  id: id(),
  organizationId: uuid("organization_id")
    .notNull()
    .references(() => organizations.id, { onDelete: "cascade" }),
  email: text("email").notNull(),
  orgRole: text("org_role").notNull(),
  tokenHash: bytea("token_hash").notNull(),
  expiresAt: stamp("expires_at").notNull(),
  acceptedAt: stamp("accepted_at"),
  acceptedBy: uuid("accepted_by").references(() => authUser.id),
  revokedAt: stamp("revoked_at"),
  invitedBy: uuid("invited_by")
    .notNull()
    .references(() => authUser.id),
});

export const workspaces = app.table("workspaces", {
  id: id(),
  organizationId: uuid("organization_id")
    .notNull()
    .references(() => organizations.id),
  name: text("name").notNull(),
  slug: text("slug").notNull(),
  colour: text("colour"),
  avatar: uuid("avatar"),
  defaultTz: text("default_tz").notNull().default("UTC"),
  latenessTolerance: interval("lateness_tolerance").notNull().default("2 hours"),
  weekStart: smallint("week_start"),
  weekendDays: smallint("weekend_days").array(),
  region: text("region").notNull().default("default"),
  portalDefaultLocale: text("portal_default_locale").notNull().default("en"),
  deletionRequestedAt: stamp("deletion_requested_at"),
  archivedAt: stamp("archived_at"),
  archivedBeforeDeletion: stamp("archived_before_deletion"),
  auditRetentionMonths: integer("audit_retention_months").notNull().default(24),
  restoreHoldAt: stamp("restore_hold_at"),
  portalHandedLinks: boolean("portal_handed_links").notNull().default(false),
  outcomesCountedAt: stamp("outcomes_counted_at"),
});

// workspaceId is NULL for a built-in role.
export const roles = app.table("roles", {
  id: id(),
  workspaceId: uuid("workspace_id").references(() => workspaces.id),
  key: text("key").notNull(),
  name: text("name").notNull(),
  permissions: text("permissions").array().notNull(),
  archivedAt: stamp("archived_at"),
});

export const workspaceMembers = app.table("workspace_members", {
  id: id(),
  workspaceId: uuid("workspace_id")
    .notNull()
    .references(() => workspaces.id, { onDelete: "cascade" }),
  userId: userId(),
  roleId: uuid("role_id")
    .notNull()
    .references(() => roles.id),
  status: text("status").notNull().default("active"),
  needsApproval: boolean("needs_approval").notNull().default(false),
});

// Written only by the invitation definers; the runtime role reads every column but the digest.
export const invitations = app.table("invitations", {
  id: id(),
  workspaceId: uuid("workspace_id")
    .notNull()
    .references(() => workspaces.id, { onDelete: "cascade" }),
  email: text("email").notNull(),
  roleId: uuid("role_id")
    .notNull()
    .references(() => roles.id),
  tokenHash: bytea("token_hash").notNull(),
  expiresAt: stamp("expires_at").notNull(),
  acceptedAt: stamp("accepted_at"),
  acceptedBy: uuid("accepted_by").references(() => authUser.id),
  revokedAt: stamp("revoked_at"),
  invitedBy: uuid("invited_by")
    .notNull()
    .references(() => authUser.id),
});

export const instanceSettings = app.table("instance_settings", {
  key: text("key").primaryKey(),
  value: jsonb("value").notNull(),
  updatedBy: uuid("updated_by"),
  updatedAt: stamp("updated_at").notNull().default(sql`clock_timestamp()`),
});

// The zone data the last complete recompute ran against: one row, reached only through the recompute definers.
export const zoneRuleState = app.table("zone_rule_state", {
  onlyRow: boolean("only_row").primaryKey().default(true),
  rule: text("rule").notNull(),
  checkedAt: stamp("checked_at").notNull().default(sql`clock_timestamp()`),
});

// Read and written only through the flag definers; no runtime role holds a privilege on either table.
export const featureFlags = app.table("feature_flags", {
  key: text("key").primaryKey(),
  description: text("description").notNull(),
  owner: text("owner").notNull(),
  removeBy: date("remove_by").notNull(),
  defaultOn: boolean("default_on").notNull().default(false),
});

export const featureFlagOverrides = app.table("feature_flag_overrides", {
  id: id(),
  flagKey: text("flag_key")
    .notNull()
    .references(() => featureFlags.key, { onDelete: "cascade" }),
  scope: text("scope").notNull(),
  scopeId: uuid("scope_id"),
  on: boolean("on").notNull(),
});

// Partitioned by month on `at`, leaf partitions not declared; written only through the audit definers. The head
// table holds the last hash of each chain (a workspace and a UTC day).
export const auditLogs = app.table(
  "audit_logs",
  {
    id: uuid("id").notNull().default(sql`uuidv7()`),
    at: stamp("at").notNull(),
    workspaceId: uuid("workspace_id"),
    organizationId: uuid("organization_id"),
    actorKind: text("actor_kind").notNull(),
    actorRef: text("actor_ref").notNull(),
    action: text("action").notNull(),
    resourceKind: text("resource_kind").notNull(),
    resourceId: text("resource_id").notNull(),
    requestId: text("request_id"),
    ipHmac: bytea("ip_hmac"),
    metadata: jsonb("metadata").notNull().default(sql`'{}'`),
    prevHash: bytea("prev_hash").notNull(),
    hash: bytea("hash").notNull(),
  },
  (table) => [primaryKey({ columns: [table.at, table.id] })],
);

// Partitioned by day on `created_at`, leaves not declared, reached only through definers. `xid` is the writer's
// transaction id (xid8), the relay's visibility cursor together with the id.
export const outbox = app.table(
  "outbox",
  {
    id: uuid("id").notNull().default(sql`uuidv7()`),
    createdAt: stamp("created_at").notNull().default(sql`clock_timestamp()`),
    xid: xid8("xid").notNull().default(sql`pg_current_xact_id()`),
    workspaceId: uuid("workspace_id"),
    type: text("type").notNull(),
    payload: jsonb("payload").notNull().default(sql`'{}'`),
    dispatchedAt: stamp("dispatched_at"),
    claimedUntil: stamp("claimed_until"),
    attempts: integer("attempts").notNull().default(0),
    deadAt: stamp("dead_at"),
  },
  (table) => [primaryKey({ columns: [table.createdAt, table.id] })],
);

// What purges have removed from the operator's totals, reached only through definers.
export const removedTotals = app.table(
  "removed_totals",
  {
    providerId: text("provider_id").notNull(),
    origin: text("origin").notNull(),
    outcome: text("outcome").notNull(),
    total: bigint("total", { mode: "bigint" }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.providerId, t.origin, t.outcome] })],
);

// The causes every copy shares: one row, reached only through definers.
export const statusCauses = app.table("status_causes", {
  onlyRow: boolean("only_row").primaryKey().default(true),
  causes: jsonb("causes"),
  evaluatedAt: stamp("evaluated_at"),
  claimedAt: stamp("claimed_at"),
});

// How a restored copy is told apart: one row, reached only through the restore definers.
export const restoreState = app.table("restore_state", {
  onlyRow: boolean("only_row").primaryKey().default(true),
  mark: bigint("mark", { mode: "bigint" }).notNull().default(0n),
  holding: boolean("holding").notNull().default(false),
  stored: boolean("stored").notNull().default(false),
});

export const workerHeartbeats = app.table("worker_heartbeats", {
  workerId: text("worker_id").primaryKey(),
  role: text("role").notNull(),
  startedAt: stamp("started_at").notNull().default(sql`clock_timestamp()`),
  seenAt: stamp("seen_at").notNull().default(sql`clock_timestamp()`),
  name: text("name"),
  version: text("version"),
  stoppedAt: stamp("stopped_at"),
  dismissedAt: stamp("dismissed_at"),
});

export const copyMinutes = app.table(
  "copy_minutes",
  {
    copyId: text("copy_id").notNull(),
    minute: stamp("minute").notNull(),
    total: integer("total").notNull(),
    failed: integer("failed").notNull(),
    refused: integer("refused").notNull(),
    bands: integer("bands").array().notNull(),
    cpuUsed: doublePrecision("cpu_used"),
    cpuAllowed: doublePrecision("cpu_allowed"),
    memPeak: bigint("mem_peak", { mode: "bigint" }),
    memLimit: bigint("mem_limit", { mode: "bigint" }),
    memMachine: bigint("mem_machine", { mode: "bigint" }),
    newKills: integer("new_kills"),
    storageFree: bigint("storage_free", { mode: "bigint" }),
    storageTotal: bigint("storage_total", { mode: "bigint" }),
    ffmpeg: text("ffmpeg"),
  },
  (t) => [primaryKey({ columns: [t.copyId, t.minute] })],
);

export const emailSuppressions = app.table("email_suppressions", {
  emailDigest: text("email_digest").primaryKey(),
  pepperVersion: text("pepper_version").default(sql`NULLIF(current_setting('app.pepper_version', true), '')`),
  reason: text("reason").notNull(),
  createdAt: stamp("created_at").notNull().default(sql`clock_timestamp()`),
});

export const retentionClasses = app.table("retention_classes", {
  class: text("class").primaryKey(),
  tableName: text("table_name").notNull(),
  kind: text("kind").notNull(),
  eventColumn: text("event_column"),
  retain: interval("retain").notNull(),
  partitionUnit: text("partition_unit"),
  scanFilter: text("scan_filter"),
});

export const auditHeads = app.table("audit_heads", {
  id: id(),
  workspaceId: uuid("workspace_id"),
  day: date("day").notNull(),
  headHash: bytea("head_hash").notNull(),
  signature: bytea("signature"),
  alg: text("alg"),
  keyId: text("key_id"),
});

// Rows come from the audit export definers; the workspace reads its own through row security.
export const auditExports = app.table("audit_exports", {
  id: id(),
  workspaceId: uuid("workspace_id")
    .notNull()
    .references(() => workspaces.id),
  requestedBy: uuid("requested_by").notNull(),
  fromDay: date("from_day").notNull(),
  toDay: date("to_day").notNull(),
  state: text("state").notNull(),
  reason: text("reason"),
  rowCount: integer("row_count"),
  byteSize: bigint("byte_size", { mode: "number" }),
  objectKey: text("object_key"),
  attempts: integer("attempts").notNull().default(0),
  leaseExpiresAt: stamp("lease_expires_at").notNull(),
  createdAt: stamp("created_at").notNull(),
  expiresAt: stamp("expires_at"),
});

// Rows come from connect definers; the app role writes the nickname only.
export const channels = app.table("channels", {
  id: id(),
  workspaceId: uuid("workspace_id")
    .notNull()
    .references(() => workspaces.id),
  providerId: text("provider_id").notNull(),
  accountKind: text("account_kind").notNull(),
  providerAccountId: text("provider_account_id").notNull(),
  instanceHost: text("instance_host"),
  displayName: text("display_name").notNull(),
  handle: text("handle"),
  nickname: text("nickname"),
  avatar: text("avatar"),
  connectionState: text("connection_state").notNull().default("needs_reconnect"),
  connectedViaShareLinkId: uuid("connected_via_share_link_id"),
  stateReason: text("state_reason"),
  disabledFromState: text("disabled_from_state"),
  health: text("health"),
  healthCheckedAt: stamp("health_checked_at"),
  healthEpisode: integer("health_episode").notNull().default(0),
  healthRefused: boolean("health_refused").notNull().default(false),
  disconnectedAt: stamp("disconnected_at"),
  reconnectDeadline: stamp("reconnect_deadline"),
  tokenExpiresAt: stamp("token_expires_at"),
  capabilityEpoch: integer("capability_epoch").notNull().default(0),
  defaultSignatureId: uuid("default_signature_id"),
  defaultUtmPresetId: uuid("default_utm_preset_id"),
});

export const channelCapabilitySnapshots = app.table(
  "channel_capability_snapshots",
  {
    workspaceId: uuid("workspace_id").notNull(),
    channelId: uuid("channel_id").notNull(),
    epoch: integer("epoch").notNull(),
    manifestDigest: text("manifest_digest").notNull(),
    apiVersion: text("api_version").notNull(),
    sunsetAt: stamp("sunset_at"),
    capabilities: jsonb("capabilities").notNull(),
    limits: jsonb("limits").notNull(),
    observedAt: stamp("observed_at").notNull().default(sql`clock_timestamp()`),
  },
  (table) => [primaryKey({ columns: [table.workspaceId, table.channelId, table.epoch] })],
);

export const syncCursors = app.table(
  "sync_cursors",
  {
    workspaceId: uuid("workspace_id").notNull(),
    channelId: uuid("channel_id").notNull(),
    stream: text("stream").notNull(),
    cursor: text("cursor").notNull(),
    syncedAt: stamp("synced_at"),
    nextSyncAt: stamp("next_sync_at"),
    errorCount: integer("error_count").notNull().default(0),
  },
  (table) => [primaryKey({ columns: [table.workspaceId, table.channelId, table.stream] })],
);

// Definer-only; the client secret is stored sealed.
const sealedSecret = () => ({
  secretCiphertext: bytea("secret_ciphertext").notNull(),
  secretIv: bytea("secret_iv").notNull(),
  secretAuthTag: bytea("secret_auth_tag").notNull(),
  secretWrapIv: bytea("secret_wrap_iv").notNull(),
  secretWrapTag: bytea("secret_wrap_tag").notNull(),
  secretWrappedDek: bytea("secret_wrapped_dek").notNull(),
  secretKeyId: text("secret_key_id").notNull(),
  secretFormatVersion: integer("secret_format_version").notNull(),
  secretGeneration: integer("secret_generation").notNull(),
});

export const providerApps = app.table("provider_apps", {
  id: id(),
  providerId: text("provider_id").notNull(),
  environment: text("environment").notNull(),
  clientId: text("client_id").notNull(),
  redirectUri: text("redirect_uri").notNull(),
  appToken: text("app_token"),
  active: boolean("active").notNull().default(true),
  ...sealedSecret(),
});

export const providerInstanceApps = app.table("provider_instance_apps", {
  id: id(),
  providerId: text("provider_id").notNull(),
  instanceHost: text("instance_host").notNull(),
  scopes: text("scopes"),
  clientId: text("client_id").notNull(),
  ...sealedSecret(),
  createdAt: stamp("created_at").notNull().defaultNow(),
});

// One salt per workspace wraps every credential's data key, so deleting it shreds them; definer-only.
export const workspaceKeySalts = app.table("workspace_key_salts", {
  workspaceId: uuid("workspace_id")
    .primaryKey()
    .references(() => workspaces.id),
  salt: bytea("salt").notNull(),
  createdAt: stamp("created_at").notNull().default(sql`clock_timestamp()`),
});

export const channelCredentials = app.table("channel_credentials", {
  id: id(),
  workspaceId: uuid("workspace_id").notNull(),
  channelId: uuid("channel_id").notNull(),
  generation: integer("generation").notNull(),
  kind: text("kind").notNull(),
  formatVersion: integer("format_version").notNull(),
  keyId: text("key_id").notNull(),
  iv: bytea("iv").notNull(),
  ciphertext: bytea("ciphertext").notNull(),
  authTag: bytea("auth_tag").notNull(),
  wrapIv: bytea("wrap_iv").notNull(),
  wrapTag: bytea("wrap_tag").notNull(),
  wrappedDek: bytea("wrapped_dek").notNull(),
  accessExpiresAt: stamp("access_expires_at"),
  refreshExpiresAt: stamp("refresh_expires_at"),
  refreshTokenDigest: text("refresh_token_digest"),
  state: text("state").notNull().default("active"),
  refreshingUntil: stamp("refreshing_until"),
  refreshOwner: text("refresh_owner"),
  refreshFencing: integer("refresh_fencing").notNull().default(0),
  refreshAttemptDigest: text("refresh_attempt_digest"),
  refreshAttemptOutcome: text("refresh_attempt_outcome"),
  refreshSweptAt: stamp("refresh_swept_at"),
  botDigest: bytea("bot_digest"),
  revokingSince: stamp("revoking_since"),
});

export const oauthFlows = app.table("oauth_flows", {
  id: id(),
  workspaceId: uuid("workspace_id").notNull(),
  userId: uuid("user_id"),
  channelId: uuid("channel_id"),
  instanceHost: text("instance_host"),
  providerId: text("provider_id").notNull(),
  shareLinkId: uuid("share_link_id"),
  shareDevice: bytea("share_device"),
  stateHash: bytea("state_hash").notNull(),
  formatVersion: integer("format_version").notNull(),
  keyId: text("key_id").notNull(),
  iv: bytea("iv").notNull(),
  ciphertext: bytea("ciphertext").notNull(),
  authTag: bytea("auth_tag").notNull(),
  wrapIv: bytea("wrap_iv").notNull(),
  wrapTag: bytea("wrap_tag").notNull(),
  wrappedDek: bytea("wrapped_dek").notNull(),
  requestUri: text("request_uri"),
  expiresAt: stamp("expires_at").notNull(),
  consumedAt: stamp("consumed_at"),
});

export const connectChallenges = app.table("connect_challenges", {
  id: id(),
  workspaceId: uuid("workspace_id").notNull(),
  providerId: text("provider_id").notNull(),
  codeHash: bytea("code_hash").notNull(),
  expiresAt: stamp("expires_at").notNull(),
  consumedAt: stamp("consumed_at"),
  channelId: uuid("channel_id"),
  formatVersion: integer("format_version"),
  keyId: text("key_id"),
  iv: bytea("iv"),
  ciphertext: bytea("ciphertext"),
  authTag: bytea("auth_tag"),
  wrapIv: bytea("wrap_iv"),
  wrapTag: bytea("wrap_tag"),
  wrappedDek: bytea("wrapped_dek"),
  botDigest: bytea("bot_digest"),
  matchedChatId: text("matched_chat_id"),
  matchedTitle: text("matched_title"),
  waitReason: text("wait_reason"),
});

export const botClaims = app.table("bot_claims", {
  botDigest: bytea("bot_digest").primaryKey(),
  pepperVersion: text("pepper_version").default(sql`NULLIF(current_setting('app.pepper_version', true), '')`),
  workspaceId: uuid("workspace_id").notNull(),
  updateOffset: bigint("update_offset", { mode: "number" }).notNull().default(0),
});

// Written only by the media definers.
export const mediaAssets = app.table("media_assets", {
  id: id(),
  workspaceId: uuid("workspace_id").notNull(),
  objectKey: text("object_key").notNull(),
  fileName: text("file_name").notNull(),
  mime: text("mime"),
  byteSize: bigint("byte_size", { mode: "number" }),
  width: integer("width"),
  height: integer("height"),
  durationMs: integer("duration_ms"),
  codecFacts: jsonb("codec_facts"),
  sha256: bytea("sha256"),
  state: text("state").notNull().default("pending_upload"),
  rejectReason: text("reject_reason"),
  inLibrary: boolean("in_library").notNull().default(false),
  altText: text("alt_text"),
  tags: text("tags").array().notNull().default(sql`'{}'`),
  source: text("source").notNull(),
  sourceRef: text("source_ref"),
  createdBy: uuid("created_by").notNull(),
  createdAt: stamp("created_at").notNull().default(sql`clock_timestamp()`),
  deletedAt: stamp("deleted_at"),
  objectRemovedAt: stamp("object_removed_at"),
  unreferencedSince: stamp("unreferenced_since"),
});

export const mediaUploads = app.table("media_uploads", {
  id: id(),
  workspaceId: uuid("workspace_id").notNull(),
  mediaId: uuid("media_id").notNull(),
  multipartUploadId: text("multipart_upload_id"),
  partSize: integer("part_size"),
  // The sha256 and size of the whole file as its sender declared them; set once with the upload id.
  declaredSha256: bytea("declared_sha256"),
  declaredSize: bigint("declared_size", { mode: "number" }),
  expiresAt: stamp("expires_at").notNull(),
  completedAt: stamp("completed_at"),
});

export const mediaDerivatives = app.table("media_derivatives", {
  id: id(),
  workspaceId: uuid("workspace_id").notNull(),
  mediaId: uuid("media_id").notNull(),
  profile: text("profile").notNull(),
  objectKey: text("object_key").notNull(),
  state: text("state").notNull().default("pending"),
  sha256: bytea("sha256"),
  byteSize: bigint("byte_size", { mode: "number" }),
  error: text("error"),
});

// The wall-clock time of a due date, without a zone: the zone is `due_tz`.
const localStamp = customType<{ data: string }>({ dataType: () => "timestamp without time zone" });

// Its text lives in the variants and `currentVersionId` is its ETag. Written only by the post definers.
export const posts = app.table("posts", {
  id: id(),
  workspaceId: uuid("workspace_id").notNull(),
  authorKind: text("author_kind").notNull(),
  authorId: uuid("author_id").notNull(),
  origin: text("origin").notNull().default("ui"),
  status: text("status").notNull().default("draft"),
  targetsTotal: integer("targets_total").notNull().default(0),
  targetsPublished: integer("targets_published").notNull().default(0),
  targetsPublishedNotLive: integer("targets_published_not_live").notNull().default(0),
  currentVersionId: uuid("current_version_id"),
  firstDueAt: stamp("first_due_at"),
  publishedAt: stamp("published_at"),
  deletedAt: stamp("deleted_at"),
  createdAt: stamp("created_at").notNull().default(sql`clock_timestamp()`),
  updatedAt: stamp("updated_at").notNull().default(sql`clock_timestamp()`),
  queueId: uuid("queue_id"),
  queueSlotAt: stamp("queue_slot_at"),
  recurrenceRuleId: uuid("recurrence_rule_id"),
  occurrenceLocal: localStamp("occurrence_local"),
  campaignId: uuid("campaign_id"),
  evergreenItemId: uuid("evergreen_item_id"),
  originPrincipal: uuid("origin_principal"),
  budgetPolicyId: uuid("budget_policy_id"),
  budgetDay: date("budget_day"),
  approvalAskedBy: uuid("approval_asked_by"),
});

// Inserted once, never changed. The snapshot holds the draft the variants are rebuilt from.
export const postVersions = app.table("post_versions", {
  id: id(),
  workspaceId: uuid("workspace_id").notNull(),
  postId: uuid("post_id").notNull(),
  versionNo: integer("version_no").notNull(),
  kind: text("kind").notNull(),
  snapshot: jsonb("snapshot").notNull(),
  snapshotHash: bytea("snapshot_hash").notNull(),
  createdBy: uuid("created_by").notNull(),
  createdAt: stamp("created_at").notNull().default(sql`clock_timestamp()`),
});

export const postVariants = app.table("post_variants", {
  id: id(),
  workspaceId: uuid("workspace_id").notNull(),
  postId: uuid("post_id").notNull(),
  channelId: uuid("channel_id").notNull(),
  locale: text("locale"),
  postType: text("post_type").notNull().default("text"),
  text: text("text").notNull().default(""),
  parts: jsonb("parts").notNull().default(sql`'[]'`),
  searchText: text("search_text").generatedAlwaysAs(sql`app.variant_search_text("text", parts)`),
  settings: jsonb("settings").notNull().default(sql`'{}'`),
  card: jsonb("card"),
  scheduleState: text("schedule_state").notNull().default("draft"),
  localDue: localStamp("local_due"),
  dueTz: text("due_tz"),
  dueAt: stamp("due_at"),
  dueDisambiguation: text("due_disambiguation"),
  resumeCount: integer("resume_count").notNull().default(0),
  heldAt: stamp("held_at"),
  heldByContact: uuid("held_by_contact"),
  restoreHeldAt: stamp("restore_held_at"),
  admitSkipUntil: stamp("admit_skip_until"),
  publishNow: boolean("publish_now").notNull().default(false),
  frozenVersionId: uuid("frozen_version_id"),
  presence: text("presence").notNull().default("present"),
  externalId: text("external_id"),
  permalink: text("permalink"),
  publishedAt: stamp("published_at"),
  createdAt: stamp("created_at").notNull().default(sql`clock_timestamp()`),
  updatedAt: stamp("updated_at").notNull().default(sql`clock_timestamp()`),
});

export const postMedia = app.table(
  "post_media",
  {
    workspaceId: uuid("workspace_id").notNull(),
    variantId: uuid("variant_id").notNull(),
    position: smallint("position").notNull(),
    mediaId: uuid("media_id").notNull(),
    altText: text("alt_text"),
    crop: jsonb("crop"),
    role: text("role").notNull().default("attachment"),
  },
  (table) => [primaryKey({ columns: [table.workspaceId, table.variantId, table.position] })],
);

// A queue is weekly slots in one zone; `paused_at` holds its posts back at first admission. Written only through the
// queue definers.
export const queues = app.table("queues", {
  id: id(),
  workspaceId: uuid("workspace_id").notNull(),
  name: text("name").notNull(),
  tz: text("tz").notNull(),
  pausedAt: stamp("paused_at"),
  version: integer("version").notNull().default(1),
  createdAt: stamp("created_at").notNull().default(sql`clock_timestamp()`),
  updatedAt: stamp("updated_at").notNull().default(sql`clock_timestamp()`),
});

export const queueChannels = app.table(
  "queue_channels",
  {
    workspaceId: uuid("workspace_id").notNull(),
    queueId: uuid("queue_id").notNull(),
    channelId: uuid("channel_id").notNull(),
  },
  (table) => [primaryKey({ columns: [table.workspaceId, table.queueId, table.channelId] })],
);

const localTime = customType<{ data: string }>({ dataType: () => "time without time zone" });
export const queueSlots = app.table("queue_slots", {
  id: id(),
  workspaceId: uuid("workspace_id").notNull(),
  queueId: uuid("queue_id").notNull(),
  weekday: smallint("weekday").notNull(),
  localTime: localTime("local_time").notNull(),
});

// One row per post and slot: the key is the slot, so no slot is given twice.
export const queueSlotClaims = app.table(
  "queue_slot_claims",
  {
    workspaceId: uuid("workspace_id").notNull(),
    queueId: uuid("queue_id").notNull(),
    slotAt: stamp("slot_at").notNull(),
    postId: uuid("post_id").notNull(),
    createdAt: stamp("created_at").notNull().default(sql`clock_timestamp()`),
  },
  (table) => [primaryKey({ columns: [table.workspaceId, table.queueId, table.slotAt] })],
);

// What a bulk delete can still give back. Written only through the bulk delete and undo definers.
export const postUndo = app.table(
  "post_undo",
  {
    workspaceId: uuid("workspace_id").notNull(),
    postId: uuid("post_id").notNull(),
    expiresAt: stamp("expires_at").notNull(),
    targets: uuid("targets").array().notNull(),
    waiting: uuid("waiting").array().notNull(),
    drafted: boolean("drafted").notNull(),
    queueId: uuid("queue_id"),
    slotAt: stamp("slot_at"),
  },
  (table) => [primaryKey({ columns: [table.workspaceId, table.postId] })],
);

// The rule of a recurring post: the occurrences are posts that name it. Written only through the recurrence definers.
export const recurrenceRules = app.table("recurrence_rules", {
  id: id(),
  workspaceId: uuid("workspace_id").notNull(),
  templatePostId: uuid("template_post_id").notNull(),
  name: text("name").notNull(),
  rule: text("rule").notNull(),
  localTime: localTime("local_time").notNull(),
  tz: text("tz").notNull(),
  startsOn: date("starts_on", { mode: "string" }).notNull(),
  active: boolean("active").notNull().default(true),
  pauseReason: text("pause_reason"),
  lastExpandedLocal: localStamp("last_expanded_local"),
  version: integer("version").notNull().default(1),
  createdBy: uuid("created_by").notNull(),
  createdAt: stamp("created_at").notNull().default(sql`clock_timestamp()`),
  updatedAt: stamp("updated_at").notNull().default(sql`clock_timestamp()`),
});

// Coloured names a post carries, and the campaign it belongs to. Written only through the label and campaign definers.
export const labels = app.table("labels", {
  id: id(),
  workspaceId: uuid("workspace_id").notNull(),
  name: text("name").notNull(),
  colour: text("colour").notNull(),
  version: integer("version").notNull().default(1),
  createdAt: stamp("created_at").notNull().default(sql`clock_timestamp()`),
  updatedAt: stamp("updated_at").notNull().default(sql`clock_timestamp()`),
});

// One plain-text record per workspace that steers connected agents. Written only through the notes definer.
export const workspaceNotes = app.table("workspace_notes", {
  workspaceId: uuid("workspace_id").primaryKey(),
  body: text("body").notNull().default(""),
  version: integer("version").notNull().default(1),
  updatedAt: stamp("updated_at").notNull().default(sql`clock_timestamp()`),
});

export const campaigns = app.table("campaigns", {
  id: id(),
  workspaceId: uuid("workspace_id").notNull(),
  name: text("name").notNull(),
  colour: text("colour").notNull(),
  archivedAt: stamp("archived_at"),
  version: integer("version").notNull().default(1),
  createdAt: stamp("created_at").notNull().default(sql`clock_timestamp()`),
  updatedAt: stamp("updated_at").notNull().default(sql`clock_timestamp()`),
});

export const postLabels = app.table(
  "post_labels",
  {
    workspaceId: uuid("workspace_id").notNull(),
    postId: uuid("post_id").notNull(),
    labelId: uuid("label_id").notNull(),
    createdAt: stamp("created_at").notNull().default(sql`clock_timestamp()`),
  },
  (table) => [primaryKey({ columns: [table.workspaceId, table.postId, table.labelId] })],
);

// A bulk import of posts: the job keeps the hash of the uploaded file and its rows, never the file.
export const importJobs = app.table("import_jobs", {
  id: id(),
  workspaceId: uuid("workspace_id").notNull(),
  createdBy: uuid("created_by").notNull(),
  fileName: text("file_name").notNull(),
  fileSha256: bytea("file_sha256").notNull(),
  state: text("state").notNull().default("staged"),
  totalRows: integer("total_rows").notNull().default(0),
  validRows: integer("valid_rows").notNull().default(0),
  invalidRows: integer("invalid_rows").notNull().default(0),
  importedRows: integer("imported_rows").notNull().default(0),
  failedRows: integer("failed_rows").notNull().default(0),
  createdAt: stamp("created_at").notNull().default(sql`clock_timestamp()`),
  updatedAt: stamp("updated_at").notNull().default(sql`clock_timestamp()`),
  mode: text("mode"),
  fetchUntil: stamp("fetch_until"),
  validateQueued: boolean("validate_queued").notNull().default(false),
});

export const importRows = app.table(
  "import_rows",
  {
    workspaceId: uuid("workspace_id").notNull(),
    jobId: uuid("job_id").notNull(),
    rowNo: integer("row_no").notNull(),
    raw: jsonb("raw").notNull(),
    errors: jsonb("errors").notNull().default(sql`'[]'`),
    postId: uuid("post_id"),
    commitError: text("commit_error"),
    version: integer("version").notNull().default(1),
    media: uuid("media").array().notNull().default(sql`'{}'`),
    fetched: boolean("fetched").notNull().default(false),
    slotQueue: uuid("slot_queue"),
    slotAt: stamp("slot_at"),
    slotReason: text("slot_reason"),
  },
  (table) => [primaryKey({ columns: [table.workspaceId, table.jobId, table.rowNo] })],
);

// The media a link of a job became, so that a redelivered fetch registers one medium.
export const importMedia = app.table(
  "import_media",
  {
    workspaceId: uuid("workspace_id").notNull(),
    jobId: uuid("job_id").notNull(),
    urlSha256: bytea("url_sha256").notNull(),
    mediaId: uuid("media_id").notNull(),
    liveId: uuid("live_id"),
    createdAt: stamp("created_at").notNull().default(sql`clock_timestamp()`),
  },
  (table) => [primaryKey({ columns: [table.workspaceId, table.jobId, table.urlSha256] })],
);

// A feed whose new items become draft posts, the channels it posts to and the items it has listed. Written only through
// the feed definers.
export const rssFeeds = app.table("rss_feeds", {
  id: id(),
  workspaceId: uuid("workspace_id").notNull(),
  url: text("url").notNull(),
  mode: text("mode").notNull().default("plain"),
  intervalMinutes: integer("interval_minutes").notNull().default(60),
  etag: text("etag"),
  lastModified: text("last_modified"),
  failures: integer("failures").notNull().default(0),
  nextFetchAt: stamp("next_fetch_at").notNull().default(sql`clock_timestamp()`),
  claimedUntil: stamp("claimed_until"),
  claimToken: uuid("claim_token"),
  lastFetchedAt: stamp("last_fetched_at"),
  lastStatus: text("last_status"),
  lastCounts: jsonb("last_counts"),
  active: boolean("active").notNull().default(true),
  pauseReason: text("pause_reason"),
  noticeStreak: integer("notice_streak").notNull().default(0),
  createdBy: uuid("created_by").notNull(),
  version: integer("version").notNull().default(1),
  createdAt: stamp("created_at").notNull().default(sql`clock_timestamp()`),
  updatedAt: stamp("updated_at").notNull().default(sql`clock_timestamp()`),
  queueId: uuid("queue_id"),
  dailyCap: integer("daily_cap").notNull().default(10),
  addSignature: boolean("add_signature").notNull().default(false),
});

export const rssFeedChannels = app.table(
  "rss_feed_channels",
  {
    workspaceId: uuid("workspace_id").notNull(),
    feedId: uuid("feed_id").notNull(),
    channelId: uuid("channel_id").notNull(),
  },
  (table) => [primaryKey({ columns: [table.workspaceId, table.feedId, table.channelId] })],
);

export const rssItems = app.table(
  "rss_items",
  {
    workspaceId: uuid("workspace_id").notNull(),
    feedId: uuid("feed_id").notNull(),
    guidHash: bytea("guid_hash").notNull(),
    link: text("link"),
    linkNorm: text("link_norm"),
    lastSeenAt: stamp("last_seen_at").notNull().default(sql`clock_timestamp()`),
    postId: uuid("post_id"),
    skipReason: text("skip_reason"),
    queuedAt: stamp("queued_at"),
  },
  (table) => [primaryKey({ columns: [table.workspaceId, table.feedId, table.guidHash] })],
);

// A pool of published posts that refills the free slots of one queue, and the posts in it. Written only through the
// evergreen definers.
export const evergreenPools = app.table("evergreen_pools", {
  id: id(),
  workspaceId: uuid("workspace_id").notNull(),
  queueId: uuid("queue_id").notNull(),
  minGapDays: integer("min_gap_days").notNull(),
  createdBy: uuid("created_by").notNull(),
  version: integer("version").notNull().default(1),
  lastFillAt: stamp("last_fill_at"),
  lastFillStatus: text("last_fill_status"),
  createdAt: stamp("created_at").notNull().default(sql`clock_timestamp()`),
  updatedAt: stamp("updated_at").notNull().default(sql`clock_timestamp()`),
});

export const evergreenItems = app.table("evergreen_items", {
  id: id(),
  workspaceId: uuid("workspace_id").notNull(),
  poolId: uuid("pool_id").notNull(),
  postId: uuid("post_id").notNull(),
  sourceVersionId: uuid("source_version_id").notNull(),
  lastUsedAt: stamp("last_used_at").notNull(),
  uses: integer("uses").notNull().default(0),
  createdAt: stamp("created_at").notNull().default(sql`clock_timestamp()`),
});

// The approval policy of a workspace, its ordered steps and who decides at each. Written only through the approval
// policy definers.
export const approvalPolicies = app.table("approval_policies", {
  id: id(),
  workspaceId: uuid("workspace_id").notNull(),
  active: boolean("active").notNull().default(true),
  deletesNeedApproval: boolean("deletes_need_approval").notNull().default(true),
  coveredOrigins: text("covered_origins").array(),
  version: integer("version").notNull().default(1),
  createdAt: stamp("created_at").notNull().default(sql`clock_timestamp()`),
  updatedAt: stamp("updated_at").notNull().default(sql`clock_timestamp()`),
});

export const approvalPolicySteps = app.table("approval_policy_steps", {
  id: id(),
  workspaceId: uuid("workspace_id").notNull(),
  policyId: uuid("policy_id").notNull(),
  stepNo: integer("step_no").notNull(),
  kind: text("kind").notNull(),
  roleKey: text("role_key"),
  minApprovals: integer("min_approvals").notNull(),
});

export const approvalStepApprovers = app.table(
  "approval_step_approvers",
  {
    workspaceId: uuid("workspace_id").notNull(),
    stepId: uuid("step_id").notNull(),
    userId: uuid("user_id").notNull(),
  },
  (table) => [primaryKey({ columns: [table.workspaceId, table.stepId, table.userId] })],
);

// Approval requests, the decisions on them and the grants that let a covered post publish, edit or delete. Written only
// through the approval definers.
export const approvalRequests = app.table("approval_requests", {
  id: id(),
  workspaceId: uuid("workspace_id").notNull(),
  postId: uuid("post_id").notNull(),
  versionId: uuid("version_id").notNull(),
  kind: text("kind").notNull(),
  policyId: uuid("policy_id"),
  policyVersion: integer("policy_version").notNull(),
  stepPlan: jsonb("step_plan").notNull(),
  state: text("state").notNull().default("open"),
  closedReason: text("closed_reason"),
  currentStep: integer("current_step").notNull().default(1),
  cycle: integer("cycle").notNull().default(0),
  variantFingerprints: jsonb("variant_fingerprints").notNull(),
  requestedBy: uuid("requested_by").notNull(),
  createdAt: stamp("created_at").notNull().default(sql`clock_timestamp()`),
  updatedAt: stamp("updated_at").notNull().default(sql`clock_timestamp()`),
  agentPolicyId: uuid("agent_policy_id"),
});

export const approvalDecisions = app.table("approval_decisions", {
  id: id(),
  workspaceId: uuid("workspace_id").notNull(),
  requestId: uuid("request_id").notNull(),
  stepNo: integer("step_no").notNull(),
  deciderKind: text("decider_kind").notNull(),
  deciderId: uuid("decider_id").notNull(),
  decision: text("decision").notNull(),
  cycle: integer("cycle").notNull(),
  claimedIdentityId: uuid("claimed_identity_id"),
  comment: text("comment"),
  fingerprint: text("fingerprint"),
  createdAt: stamp("created_at").notNull().default(sql`clock_timestamp()`),
  portalGrantId: uuid("portal_grant_id"),
  handedBy: uuid("handed_by"),
});

export const approvalGrants = app.table("approval_grants", {
  id: id(),
  workspaceId: uuid("workspace_id").notNull(),
  variantId: uuid("variant_id").notNull(),
  requestId: uuid("request_id").notNull(),
  kind: text("kind").notNull(),
  fingerprint: text("fingerprint").notNull(),
  manifestDigest: text("manifest_digest").notNull(),
  consumedAt: stamp("consumed_at"),
  consumedByOperationId: uuid("consumed_by_operation_id"),
  revokedAt: stamp("revoked_at"),
  revokeReason: text("revoke_reason"),
});

// Comments on a post and the suggestions a member can apply. Written only through the comment definers.
export const contentComments = app.table("content_comments", {
  id: id(),
  workspaceId: uuid("workspace_id").notNull(),
  postId: uuid("post_id").notNull(),
  versionId: uuid("version_id").notNull(),
  anchor: jsonb("anchor"),
  visibility: text("visibility").notNull().default("team"),
  authorKind: text("author_kind").notNull(),
  authorId: uuid("author_id").notNull(),
  body: text("body").notNull(),
  suggestion: jsonb("suggestion"),
  appliedVersionId: uuid("applied_version_id"),
  resolvedAt: stamp("resolved_at"),
  createdAt: stamp("created_at").notNull().default(sql`clock_timestamp()`),
  authorName: text("author_name"),
  editedAt: stamp("edited_at"),
  deletedAt: stamp("deleted_at"),
});

// The client reviewer: contacts, the identities their decisions claim, grants, the rows a grant lets a portal session
// read and the raw addresses of decisions. Written only through the portal definers.
export const portalContacts = app.table("portal_contacts", {
  id: id(),
  workspaceId: uuid("workspace_id").notNull(),
  email: text("email").notNull(),
  displayName: text("display_name"),
  locale: text("locale").notNull().default("en"),
  status: text("status").notNull().default("active"),
  createdAt: stamp("created_at").notNull().default(sql`clock_timestamp()`),
});

export const portalContactIdentities = app.table("portal_contact_identities", {
  id: id(),
  workspaceId: uuid("workspace_id").notNull(),
  portalContactId: uuid("portal_contact_id").notNull(),
  claimedName: text("claimed_name").notNull(),
  claimedEmail: text("claimed_email").notNull(),
  createdAt: stamp("created_at").notNull().default(sql`clock_timestamp()`),
});

export const portalGrants = app.table("portal_grants", {
  id: id(),
  workspaceId: uuid("workspace_id").notNull(),
  portalContactId: uuid("portal_contact_id").notNull(),
  scope: text("scope").notNull(),
  expiresAt: stamp("expires_at").notNull().default(sql`clock_timestamp() + interval '14 days'`),
  revokedAt: stamp("revoked_at"),
  createdBy: uuid("created_by").notNull(),
  tokenHash: bytea("token_hash").notNull(),
  deviceCookieHash: bytea("device_cookie_hash"),
  tokenConsumedAt: stamp("token_consumed_at"),
  createdAt: stamp("created_at").notNull().default(sql`clock_timestamp()`),
  handed: boolean("handed").notNull().default(false),
});

export const approvalStepPortalContacts = app.table(
  "approval_step_portal_contacts",
  {
    workspaceId: uuid("workspace_id").notNull(),
    stepId: uuid("step_id").notNull(),
    portalContactId: uuid("portal_contact_id").notNull(),
  },
  (table) => [primaryKey({ columns: [table.workspaceId, table.stepId, table.portalContactId] })],
);

export const clientReviewItems = app.table(
  "client_review_items",
  {
    workspaceId: uuid("workspace_id").notNull(),
    grantId: uuid("grant_id").notNull(),
    postId: uuid("post_id").notNull(),
    versionId: uuid("version_id").notNull(),
    expiresAt: stamp("expires_at").notNull(),
    revokedAt: stamp("revoked_at"),
    createdAt: stamp("created_at").notNull().default(sql`clock_timestamp()`),
  },
  (table) => [primaryKey({ columns: [table.workspaceId, table.grantId, table.versionId] })],
);

export const portalDecisionIps = app.table(
  "portal_decision_ips",
  {
    decisionId: uuid("decision_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    ip: bytea("ip").notNull(),
    ipHmac: bytea("ip_hmac").notNull(),
    createdAt: stamp("created_at").notNull().default(sql`clock_timestamp()`),
  },
  (table) => [primaryKey({ columns: [table.workspaceId, table.decisionId] })],
);

// A read-only link to the calendar or to one post. Written only through definers; the digests are never read.
export const shareLinks = app.table("share_links", {
  id: id(),
  workspaceId: uuid("workspace_id").notNull(),
  kind: text("kind").notNull(),
  tokenHash: bytea("token_hash").notNull(),
  deviceCookieHash: bytea("device_cookie_hash"),
  expiresAt: stamp("expires_at").notNull().default(sql`clock_timestamp() + interval '14 days'`),
  revokedAt: stamp("revoked_at"),
  lastUsedAt: stamp("last_used_at"),
  consumedAt: stamp("consumed_at"),
  commentWindowAt: stamp("comment_window_at"),
  commentCount: integer("comment_count").notNull().default(0),
  commentTotal: integer("comment_total").notNull().default(0),
  createdBy: uuid("created_by").notNull(),
  createdAt: stamp("created_at").notNull().default(sql`clock_timestamp()`),
});

export const shareLinkItems = app.table(
  "share_link_items",
  {
    workspaceId: uuid("workspace_id").notNull(),
    linkId: uuid("link_id").notNull(),
    postId: uuid("post_id").notNull(),
    versionId: uuid("version_id").notNull(),
  },
  (table) => [primaryKey({ columns: [table.workspaceId, table.linkId, table.postId] })],
);

// The provider a connect link connects, the host it fixes and the account the agency expects.
export const shareLinkConnect = app.table(
  "share_link_connect",
  {
    workspaceId: uuid("workspace_id").notNull(),
    linkId: uuid("link_id").notNull(),
    providerId: text("provider_id").notNull(),
    instanceHost: text("instance_host"),
    expectedAccount: text("expected_account"),
  },
  (table) => [primaryKey({ columns: [table.workspaceId, table.linkId] })],
);

// One row per device that opened a connect link; the digest is never read by a runtime role.
export const shareLinkDevices = app.table(
  "share_link_devices",
  {
    workspaceId: uuid("workspace_id").notNull(),
    linkId: uuid("link_id").notNull(),
    deviceCookieHash: bytea("device_cookie_hash").notNull(),
    createdAt: stamp("created_at").notNull().default(sql`clock_timestamp()`),
  },
  (table) => [primaryKey({ columns: [table.workspaceId, table.linkId, table.deviceCookieHash] })],
);

// Saved text, templates, ideas and the mention lookup cache. Written only through their definers.
export const snippets = app.table("snippets", {
  id: id(),
  workspaceId: uuid("workspace_id").notNull(),
  kind: text("kind").notNull(),
  name: text("name").notNull(),
  body: text("body").notNull(),
  version: integer("version").notNull().default(1),
  createdBy: uuid("created_by").notNull(),
  createdAt: stamp("created_at").notNull().default(sql`clock_timestamp()`),
  updatedAt: stamp("updated_at").notNull().default(sql`clock_timestamp()`),
});

export const hashtagGroups = app.table("hashtag_groups", {
  id: id(),
  workspaceId: uuid("workspace_id").notNull(),
  name: text("name").notNull(),
  tags: text("tags").array().notNull(),
  version: integer("version").notNull().default(1),
  createdBy: uuid("created_by").notNull(),
  createdAt: stamp("created_at").notNull().default(sql`clock_timestamp()`),
  updatedAt: stamp("updated_at").notNull().default(sql`clock_timestamp()`),
});

export const templates = app.table("templates", {
  id: id(),
  workspaceId: uuid("workspace_id").notNull(),
  name: text("name").notNull(),
  snapshot: jsonb("snapshot").notNull(),
  version: integer("version").notNull().default(1),
  createdBy: uuid("created_by").notNull(),
  createdAt: stamp("created_at").notNull().default(sql`clock_timestamp()`),
  updatedAt: stamp("updated_at").notNull().default(sql`clock_timestamp()`),
});

export const ideas = app.table("ideas", {
  id: id(),
  workspaceId: uuid("workspace_id").notNull(),
  title: text("title").notNull(),
  body: text("body").notNull().default(""),
  searchText: text("search_text").generatedAlwaysAs(sql`app.search_fold(title || ' ' || body)`),
  status: text("status").notNull().default("open"),
  version: integer("version").notNull().default(1),
  createdBy: uuid("created_by").notNull(),
  createdAt: stamp("created_at").notNull().default(sql`clock_timestamp()`),
  updatedAt: stamp("updated_at").notNull().default(sql`clock_timestamp()`),
});

export const ideaPosts = app.table(
  "idea_posts",
  {
    workspaceId: uuid("workspace_id").notNull(),
    ideaId: uuid("idea_id").notNull(),
    postId: uuid("post_id").notNull(),
    createdAt: stamp("created_at").notNull().default(sql`clock_timestamp()`),
  },
  (table) => [primaryKey({ columns: [table.workspaceId, table.ideaId, table.postId] })],
);

export const mentionCache = app.table(
  "mention_cache",
  {
    workspaceId: uuid("workspace_id").notNull(),
    channelId: uuid("channel_id").notNull(),
    providerUserId: text("provider_user_id").notNull(),
    handle: text("handle").notNull(),
    displayName: text("display_name").notNull().default(""),
    fetchedAt: stamp("fetched_at").notNull().default(sql`clock_timestamp()`),
  },
  (table) => [primaryKey({ columns: [table.workspaceId, table.channelId, table.providerUserId] })],
);

export const idempotencyKeys = app.table(
  "idempotency_keys",
  {
    workspaceId: uuid("workspace_id").notNull(),
    principalKind: text("principal_kind").notNull(),
    principalId: uuid("principal_id").notNull(),
    key: text("key").notNull(),
    requestHash: bytea("request_hash").notNull(),
    state: text("state").notNull().default("in_flight"),
    inFlightUntil: stamp("in_flight_until")
      .notNull()
      .default(sql`clock_timestamp() + interval '120 seconds'`),
    holder: uuid("holder").notNull().default(sql`gen_random_uuid()`),
    responseStatus: integer("response_status"),
    responseBody: jsonb("response_body"),
    responseHeaders: jsonb("response_headers").notNull().default(sql`'{}'::jsonb`),
    expiresAt: stamp("expires_at").notNull().default(sql`clock_timestamp() + interval '24 hours'`),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.principalKind, table.principalId, table.key] }),
  ],
);
