import { Trans, useLingui } from "@lingui/react/macro";
import { type ReactNode, useEffect, useState } from "react";
import { z } from "zod";
import { ApiError, request } from "../../http/client";
import type { IconName } from "../../ui/icon";
import { LocalizedDateTime } from "../../ui/localized";
import { LabelTag, StatusTag, TagRow, type Tone } from "../../ui/tag";

/** Where a pasted secret is found, in the words of the network's own package. */
export const secretSourceSchema = z.object({ en: z.string(), ar: z.string() }).nullable().default(null);
export type SecretSource = z.infer<typeof secretSourceSchema>;

export const channelSchema = z.object({
  id: z.uuid(),
  provider_id: z.string(),
  display_name: z.string(),
  nickname: z.string().nullable(),
  handle: z.string().nullable(),
  connection_state: z.string(),
  health: z.string().nullable(),
  health_checked_at: z.string().nullable(),
  token_expires_at: z.string().nullable().default(null),
  disconnected_at: z.string().nullable().default(null),
  reconnect_deadline: z.string().nullable(),
  actions: z.array(z.string()),
  default_signature_id: z.uuid().nullable().default(null),
  default_utm_preset_id: z.uuid().nullable().default(null),
  default_signature: z.string().nullable().default(null),
  default_utm: z
    .object({
      source: z.string(),
      medium: z.string(),
      campaign: z.string(),
      content: z.string().nullable(),
      term: z.string().nullable(),
    })
    .nullable()
    .default(null),
  /** The limits of this channel's own server, where it states them. */
  limits: z.record(z.string(), z.number()).optional(),
});
export type Channel = z.infer<typeof channelSchema>;

export const dateOf = (value: string | null): Date | null => {
  const date = value === null ? null : new Date(value);
  return date === null || Number.isNaN(date.getTime()) ? null : date;
};
export const RECONNECTABLE = new Set(["needs_reconnect", "disconnected", "revoked_by_provider"]);

const settingSchema = z.object({
  key: z.string(),
  type: z.enum(["string", "number", "boolean"]),
  default: z.union([z.string(), z.number(), z.boolean()]),
  allowed: z.array(z.string()).nullable(),
});
/** A setting a platform declares for its posts: its key, type, default and, for text, the values it takes. */
export type DeclaredSetting = z.infer<typeof settingSchema>;

export const providersSchema = z.array(
  z.object({
    id: z.string(),
    display_name: z.string(),
    secret_kind: z.enum(["bot_token", "webhook_url"]).nullable().default(null),
    secret_help: secretSourceSchema,
    capabilities: z.array(z.string()).default([]),
    linkable: z.boolean().default(false),
    needs_instance_host: z.boolean().default(false),
    settings: z.array(settingSchema).default([]),
    warning_setting: z.string().nullable().default(null),
  }),
);
export interface ProviderInfo {
  readonly settings: readonly DeclaredSetting[];
  readonly name: string;
  readonly secretKind: "bot_token" | "webhook_url" | null;
  readonly secretSource: SecretSource;
  readonly capabilities: readonly string[];
  /** A client can connect it through a link. */
  readonly linkable: boolean;
  /** The host a link for it fixes must be typed. */
  readonly needsHost: boolean;
  /** The setting whose text is the content warning, where the platform has one. */
  readonly warningSetting: string | null;
}

/** The platforms by id, and whether the read has ended: a page that waits for names must not wait for a failed read. */
export function useProviders(
  ws: string,
  asked = true,
): { names: ReadonlyMap<string, ProviderInfo>; ended: boolean } {
  const [names, setNames] = useState<ReadonlyMap<string, ProviderInfo>>(new Map());
  const [ended, setEnded] = useState(false);
  useEffect(() => {
    if (!asked) return;
    let live = true;
    request(providersSchema, `/api/v1/workspaces/${ws}/providers`).then(
      (providers) => {
        if (!live) return;
        setNames(
          new Map(
            providers.map((one) => [
              one.id,
              {
                name: one.display_name,
                secretKind: one.secret_kind,
                secretSource: one.secret_help,
                capabilities: one.capabilities,
                linkable: one.linkable,
                needsHost: one.needs_instance_host,
                settings: one.settings,
                warningSetting: one.warning_setting,
              },
            ]),
          ),
        );
        setEnded(true);
      },
      (error: unknown) => {
        if (!(error instanceof ApiError)) throw error;
        if (live) setEnded(true);
      },
    );
    return () => {
      live = false;
    };
  }, [ws, asked]);
  return { names, ended };
}

// A failed read never fails the page: the platform shows by its id and no chips.

// A value the page does not know gets the unknown word, never Connected.
export function useWords() {
  const { t } = useLingui();
  return {
    state: new Map([
      ["connected", t({ id: "channels.hub.state.connected", message: "Connected" })],
      ["needs_reconnect", t({ id: "connect.result.state.needs_reconnect", message: "Reconnect needed" })],
      ["disconnected", t({ id: "connect.result.state.disconnected", message: "Disconnected" })],
      [
        "revoked_by_provider",
        t({ id: "connect.result.state.revoked_by_provider", message: "Access removed" }),
      ],
      ["disabled", t({ id: "connect.result.state.disabled", message: "Turned off" })],
      [
        "pending_confirmation",
        t({ id: "connect.result.state.pending_confirmation", message: "Waiting for confirmation" }),
      ],
    ]),
    unknownState: t({ id: "connect.result.state.unknown", message: "Unknown" }),
    health: new Map([
      ["ok", t({ id: "channels.hub.health.ok", message: "Healthy" })],
      ["degraded", t({ id: "channels.hub.health.degraded", message: "Slow or limited" })],
      ["failing", t({ id: "channels.hub.health.failing", message: "Failing" })],
      ["unknown", t({ id: "channels.hub.health.unknown", message: "Not checked yet" })],
    ]),
    capability: new Map([
      ["text", t({ id: "channels.capability.text", message: "Text" })],
      ["image", t({ id: "channels.capability.image", message: "Images" })],
      ["video", t({ id: "channels.capability.video", message: "Video" })],
      ["link_card", t({ id: "channels.capability.link_card", message: "Link cards" })],
      ["thread", t({ id: "channels.capability.thread", message: "Threads" })],
      ["first_comment", t({ id: "channels.capability.first_comment", message: "First comment" })],
      ["edit", t({ id: "channels.capability.edit", message: "Edit after posting" })],
      ["delete", t({ id: "channels.capability.delete", message: "Delete after posting" })],
      ["refresh", t({ id: "channels.capability.refresh", message: "Renews its own access" })],
    ]),
  };
}
export type Words = ReturnType<typeof useWords>;

const CHANNEL_LOOKS = {
  good: ["success", "done"],
  attention: ["attention", "attention"],
  off: ["neutral", "off"],
} as const satisfies Record<string, readonly [Tone, IconName]>;

function kindOfChannel(state: string, health: string | null): keyof typeof CHANNEL_LOOKS {
  if (state === "disabled" || state === "unknown") return "off";
  const working = state === "connected" && health !== "degraded" && health !== "failing";
  return working ? "good" : "attention";
}

/** The state of a channel's connection in words, on the tint of its kind: working, needs a person, or off. */
export function ChannelTag({
  state,
  health,
  children,
  ...marks
}: {
  state: string;
  health: string | null;
  children: ReactNode;
  readonly [data: `data-${string}`]: string | undefined;
}) {
  const kind = kindOfChannel(state, health);
  const [tone, mark] = CHANNEL_LOOKS[kind];
  return (
    <StatusTag {...marks} data-mark={kind} tone={tone} mark={mark}>
      {children}
    </StatusTag>
  );
}

// A capability the page has no word for is not shown: a raw id is never a label.
export function CapabilityChips({ capabilities, words }: { capabilities: readonly string[]; words: Words }) {
  const shown = capabilities.flatMap((one) => words.capability.get(one) ?? []);
  if (shown.length === 0) return null;
  return (
    <TagRow
      tags={shown.map((word) => ({ key: word, tag: <LabelTag data-testid="card-capability" name={word} /> }))}
    />
  );
}

// The end of an access that cannot renew itself; only a connected channel has one, and nothing here promises a refresh.
export function ExpiryHint({ row, zone }: { row: Channel; zone: string }) {
  const ends = row.connection_state === "connected" ? dateOf(row.token_expires_at) : null;
  if (ends === null) return null;
  return (
    <span data-testid="card-expiry" className="text-sm">
      <Trans id="channels.expiry">
        Access ends <LocalizedDateTime value={ends} timeZone={zone} />
      </Trans>
    </span>
  );
}
