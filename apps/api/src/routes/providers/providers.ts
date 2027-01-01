import { snapshotOf } from "@shoutory/provider-sdk/snapshot";
import { z } from "zod";
import { redirectUriOf } from "../../channels/connect.js";
import type { HealthProvider } from "../../channels/health.js";
import { expiryOf } from "../../health/monitoring.js";
import { type App, defineRoute } from "../../http/define-route.js";
import { asAdmin } from "../admin/admin.js";

// The answers are allowlists: nothing of a manifest's scopes, hosts, limit sources or quotas, and nothing of the adapter,
// leaves the server. The workspace answer carries what the composer needs to count and check text and media: the
// capabilities, the counting rule, the limits as plain numbers (a limit the manifest lacks is left out), the follow-up
// roles and whether a follow-up is a reply or a message of its own.

type Providers = Readonly<Record<string, HealthProvider>>;

const workspaceParams = z.strictObject({ workspace_id: z.uuid().transform((id) => id.toLowerCase()) });

const sorted = (providers: Providers) => Object.entries(providers).sort(([a], [b]) => (a < b ? -1 : 1));

// A provider whose accounts live on servers people choose needs the host typed before the connect.
const needsInstanceHost = ({ manifest }: HealthProvider) => manifest.egressHostSource === "channel";

// Accounts on servers a person names are found from the account typed, not from a host.
const needsLoginHint = ({ manifest }: HealthProvider) => manifest.egressHostSource === "open";

// The version of the network's API in use and the day posting that way ends; null where none is named.
function networkApiOf({ manifest }: HealthProvider, now: Date) {
  const { apiVersion } = snapshotOf(manifest, now);
  return { api_version: apiVersion === "none" ? null : apiVersion, api_ends_on: expiryOf(manifest, now) };
}

export function composerLimits({ manifest }: Pick<HealthProvider, "manifest">) {
  const { textLength, textBytes, mediaMaxCount, hashtagMaxCount, captionLength, altTextLength } =
    manifest.limits;
  const { videoMaxCount, mediaMaxCountWithVideo, mediaMaxCountWithAnimation } = manifest.limits;
  return {
    ...(videoMaxCount && { video_max_count: videoMaxCount.value }),
    ...(mediaMaxCountWithVideo && { media_max_count_with_video: mediaMaxCountWithVideo.value }),
    ...(mediaMaxCountWithAnimation && { media_max_count_with_animation: mediaMaxCountWithAnimation.value }),
    ...(captionLength && { caption_length: captionLength.value }),
    // Zero says the network carries no alt text.
    ...(altTextLength && { alt_length: altTextLength.value }),
    ...(textLength && { text_length: textLength.value }),
    ...(textBytes && { text_bytes: textBytes.value }),
    ...(mediaMaxCount && { media_max_count: mediaMaxCount.value }),
    ...(hashtagMaxCount && { hashtag_max_count: hashtagMaxCount.value }),
  };
}

// The settings a post may carry, by key, so a client can state a value's type and the values a text setting takes.
function declaredSettings({ manifest }: HealthProvider) {
  const { providerDefault = {}, settingsAllowed = {}, settingsText = {} } = manifest;
  // The settings with a text rule keep the manifest's order: a title is read before its text.
  const ruled = Object.keys(settingsText);
  return Object.entries(providerDefault)
    .sort(([a], [b]) => ruled.indexOf(a) - ruled.indexOf(b) || (a < b ? -1 : 1))
    .map(([key, fallback]) => {
      const rule = settingsText[key];
      return {
        key,
        type: typeof fallback,
        default: fallback,
        allowed: settingsAllowed[key] ?? null,
        ...(rule ? { max_length: rule.max, ...(rule.link ? { link: true } : {}) } : {}),
      };
    });
}

// What a person pastes instead of authorizing, for the providers whose credential is a secret they hold.
const secretKind = ({ manifest }: HealthProvider) =>
  manifest.auth.method === "bot_token" || manifest.auth.method === "webhook_url"
    ? manifest.auth.method
    : null;

// A client can connect through a link when the provider authorizes by redirect and needs nothing typed but a host,
// which the link then fixes: no account to type, no pasted secret.
export const linkable = (provider: HealthProvider): boolean =>
  provider.adapter.connect?.authorize !== undefined &&
  provider.adapter.connect.exchangeCode !== undefined &&
  !needsLoginHint(provider) &&
  secretKind(provider) === null;
export { needsInstanceHost };

// A provider whose server fetches documents from this app can only connect when the app is reachable over public https.
function needsPublicOrigin({ adapter }: HealthProvider, publicOrigin: string): boolean {
  if (adapter.connect?.publicDocuments === undefined) return false;
  const { protocol, hostname } = new URL(publicOrigin);
  return protocol !== "https:" || hostname === "localhost" || hostname.endsWith(".localhost");
}

// What an operator does to let a provider's accounts connect: a secret provider needs nothing, an instance provider
// registers itself on each server, one whose server reads this app's client document publishes it, any other has one
// redirect address to register.
function registrationOf(provider: HealthProvider) {
  if (secretKind(provider) !== null) return "none";
  if (needsInstanceHost(provider)) return "per_server";
  if (provider.adapter.connect?.publicDocuments !== undefined) return "client_document";
  return "redirect_uri";
}

export function registerProviders(
  app: App,
  providers: Providers,
  publicOrigin: string,
  now: () => number,
): void {
  defineRoute(app, {
    method: "get",
    path: "/api/v1/workspaces/{workspace_id}/providers",
    policy: "session",
    access: { workspace: "workspace_id", permission: "channels.view" },
    params: workspaceParams,
    handler: () =>
      sorted(providers).map(([id, provider]) => ({
        id,
        display_name: provider.manifest.displayName,
        lifecycle: provider.manifest.lifecycle,
        auth_kind: provider.manifest.auth.method,
        connectable: provider.adapter.connect !== undefined,
        linkable: linkable(provider),
        needs_instance_host: needsInstanceHost(provider),
        needs_login_hint: needsLoginHint(provider),
        secret_kind: secretKind(provider),
        secret_help: provider.manifest.auth.secretSource ?? null,
        needs_public_origin: needsPublicOrigin(provider, publicOrigin),
        capabilities: provider.manifest.capabilities,
        counting: provider.manifest.counting,
        limits: composerLimits(provider),
        ...(provider.manifest.animationTypes && { animation_types: provider.manifest.animationTypes }),
        follow_up_roles: provider.manifest.followUpRoles,
        follow_ups_are_messages: provider.manifest.followUpsAreMessages === true,
        mention_syntax: provider.manifest.mentionSyntax?.template ?? null,
        settings: declaredSettings(provider),
        edit_settings: provider.manifest.editSettings ?? [],
        settings_in_text_limit: provider.manifest.settingsInTextLimit ?? [],
        warning_setting: provider.manifest.warningSetting ?? null,
        sensitive_setting: provider.manifest.sensitiveSetting ?? null,
      })),
  });
  defineRoute(app, {
    method: "get",
    path: "/api/v1/admin/providers",
    policy: "session",
    access: "user",
    handler: ({ inUserTx }) =>
      asAdmin(inUserTx, async () =>
        sorted(providers).map(([id, provider]) => {
          const registration = registrationOf(provider);
          return {
            id,
            display_name: provider.manifest.displayName,
            lifecycle: provider.manifest.lifecycle,
            auth_kind: provider.manifest.auth.method,
            needs_instance_host: needsInstanceHost(provider),
            registration,
            redirect_uri: registration === "redirect_uri" ? redirectUriOf(publicOrigin, id) : null,
            ...networkApiOf(provider, new Date(now())),
          };
        }),
      ),
  });
}
