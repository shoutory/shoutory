import { sql } from "drizzle-orm";
import { boolean, integer, jsonb, pgSchema, text, timestamp, uuid } from "drizzle-orm/pg-core";

// The tables the sign-in library reads and writes, reached only through the auth role. The migration files are the
// source of truth for the database; a test compares this file with the migrated catalog.
const auth = pgSchema("auth");

const id = () => uuid("id").primaryKey().default(sql`uuidv7()`);
const stamp = (name: string) => timestamp(name, { withTimezone: true });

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
