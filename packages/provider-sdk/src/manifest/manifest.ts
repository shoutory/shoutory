import { countingRuleSchema } from "@shoutory/core/counting";
import { BUCKET_KEY_NAMES } from "@shoutory/core/ledger/client";
import { z } from "zod";

const date = z.iso.date();
const httpsUrl = z.url({ protocol: /^https$/ });
const seconds = z.int().positive().max(31_536_000);
// What the ledger's definers accept: a lease, a call timeout and a bucket window never exceed these, so a manifest that
// parses can always be claimed, heartbeaten and rate limited.
const leaseSeconds = z.int().positive().max(3_600);
const name = z.string().min(1).max(64);

// A provider limit is a fact about the provider, so it names where it was read and when (never a bare number).
const limitSchema = z.strictObject({
  value: z.int().nonnegative(),
  source: httpsUrl,
  checked: date,
});

const retrySafetySchema = z.enum(["safe", "read_back_first", "never"]);

// How the provider writes a mention in the text of a post: a template with `{handle}` once, and where that was read.
const mentionSyntaxSchema = z.strictObject({
  template: z
    .string()
    .max(32)
    .refine((template) => template.split("{handle}").length === 2, {
      message: "the template holds {handle} once",
    }),
  source: httpsUrl,
  checked: date,
});

const apiVersionSchema = z.strictObject({
  version: name,
  introduced: date,
  sunset: date.optional(),
  docsUrl: httpsUrl,
  probeUrl: httpsUrl.optional(),
  checked: date,
});

// How the network draws a post, as data: a screen draws it from this alone and never learns which network it is. What
// the network's own pages or source do not state is left out, and the screen draws the neutral form of it.

// A number read off a network names where it was read and when.
const measured = <T extends z.ZodNumber>(value: T) =>
  z.strictObject({ value, source: httpsUrl, checked: date });

// A width divided by a height.
const ratio = z.number().positive().max(100);

const LOOK_PARTS = ["head", "text", "media", "card", "actions"] as const;

const lookSchema = z.strictObject({
  frame: z.enum(["column", "message", "headed", "picture_first", "bubble", "full_screen", "pin", "titled"]),
  // The parts of a post from the top down.
  order: z
    .array(z.enum(LOOK_PARTS))
    .min(1)
    .refine((parts) => new Set(parts).size === parts.length, "a part is listed once")
    .optional(),
  // The shape of the account's picture, and of its initials where there is none.
  avatar: z.strictObject({ shape: z.enum(["round", "square", "none"]) }).optional(),
  media: z
    .strictObject({
      // The narrowest and the widest a lone picture is drawn.
      min: measured(ratio).optional(),
      max: measured(ratio).optional(),
      // How several pictures stand together, and the most of them that are shown.
      grid: z.enum(["tiles", "slides", "stack"]).optional(),
      most: measured(z.int().positive().max(100)).optional(),
    })
    .optional(),
  card: z
    .strictObject({
      ratio: measured(ratio).optional(),
      place: z.enum(["above_text", "below_text"]).optional(),
      // A post with a picture or a video shows no link card.
      only_without_media: z.boolean().optional(),
    })
    .optional(),
  // How many marks stand under a post.
  actions: measured(z.int().min(0).max(5)).optional(),
});

const CAPABILITIES = [
  "text",
  "image",
  "video",
  "link_card",
  "thread",
  "first_comment",
  "edit",
  "delete",
  "refresh",
  // The adapter can look accounts up by name for the mention picker.
  "mentions_lookup",
] as const;

const HOST_LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

// A host name of at least two lowercase RFC 1123 labels whose top label is not all digits (an IP literal is not a name),
// with a wildcard only as `*.` in front of at least two labels (never a whole suffix such as `*.com`).
function isEgressHost(value: string): boolean {
  const labels = (value.startsWith("*.") ? value.slice(2) : value).split(".");
  return (
    labels.length >= 2 &&
    labels.every((label) => HOST_LABEL.test(label)) &&
    !/^\d+$/.test(labels.at(-1) ?? "")
  );
}

const manifestShape = z.strictObject({
  id: z.string().regex(/^[a-z][a-z0-9_]{0,31}$/),
  // Shown in the generated capability table, so no table separator or line break.
  displayName: name.regex(/^[^|\r\n]+$/),
  lifecycle: z.enum(["beta", "ga"]),
  auth: z.strictObject({
    method: z.enum(["oauth2", "oauth2_pkce", "api_key", "bot_token", "app_password", "webhook_url"]),
    // Where a person gets the secret they paste, in the network's own menu names.
    secretSource: z.strictObject({ en: z.string().max(300), ar: z.string().max(300) }).optional(),
  }),
  scopes: z.array(name).max(64),
  capabilities: z.array(z.enum(CAPABILITIES)).max(CAPABILITIES.length),
  readBackMode: z.enum(["A", "B", "C", "D", "E"]),
  idempotency: z.strictObject({
    mechanism: z.enum(["header", "nonce", "natural_key", "none"]),
    keyWindowSeconds: z.int().nonnegative().max(31_536_000),
    resendAfterUnknown: z.enum(["same_key_in_window", "read_back_only"]),
  }),
  retrySafety: z.strictObject({
    prepare: retrySafetySchema,
    commit: retrySafetySchema,
    readBack: retrySafetySchema,
    edit: retrySafetySchema.optional(),
    delete: retrySafetySchema.optional(),
  }),
  rateLimits: z
    .array(
      z.strictObject({
        name,
        scope: z.enum(["account", "chat", "webhook", "instance", "app"]),
        key: z.enum(BUCKET_KEY_NAMES),
        max: z.int().positive().max(10_000),
        windowSeconds: z.int().positive().max(86_400),
        // What spends a token: every turn, each media upload, or a delete turn only.
        spentBy: z.enum(["turn", "upload", "delete"]).default("turn"),
      }),
    )
    .max(32),
  actionWindows: z.strictObject({ edit: seconds.optional(), delete: seconds.optional() }),
  // The hosts a provider's calls may reach: a closed list, the channel's own stored instance host (never a wildcard), or
  // `open` for a provider whose accounts live on servers a person names and that no list can hold (the user URL policy of
  // the egress client). Exactly one of the two fields is declared.
  egressHosts: z.array(z.string().max(253).refine(isEgressHost, "not a host name")).min(1).max(32).optional(),
  egressHostSource: z.enum(["channel", "open"]).optional(),
  sunset: date.optional(),
  // Whole numbers only: a default is merged into the settings a post stores, and those hold safe integers alone.
  providerDefault: z
    .record(name, z.union([z.string().max(256), z.number().refine(Number.isSafeInteger), z.boolean()]))
    .optional(),
  // The values a text setting may take, by key: the adapter takes exactly these, an import and a save refuse any other,
  // and the default of the key must be one of them.
  settingsAllowed: z.record(name, z.array(z.string().max(256)).min(1).max(32)).optional(),
  // The longest a text setting may be and whether it is a link; a save refuses any other value. The length is counted
  // in code points where `counting` says so, and in UTF-16 units otherwise.
  settingsText: z
    .record(name, z.strictObject({ max: z.int().positive().max(10_000), link: z.literal(true).optional() }))
    .optional(),
  followUpRoles: z.array(z.enum(["thread_reply", "first_comment"])).max(2),
  // True where the network has no reply for a part or a first comment: each arrives as a message of its own.
  followUpsAreMessages: z.boolean().optional(),
  leaseSeconds: z.strictObject({
    prepare: leaseSeconds,
    commit: leaseSeconds,
    readBack: leaseSeconds,
    edit: leaseSeconds.optional(),
    delete: leaseSeconds.optional(),
  }),
  // A stopping worker waits 105 seconds, so a call that changes something has to end before that.
  callTimeoutSeconds: z.int().positive().max(100),
  // A media upload is a larger call than the others; the wait for a provider to finish processing a medium is bounded.
  uploadTimeoutSeconds: z.int().positive().max(3_600).optional(),
  maxProcessingSeconds: z.int().positive().max(86_400).optional(),
  retryAfterMaxSeconds: z.int().positive().max(86_400),
  dispatchMarginSeconds: z.int().nonnegative().max(3_600),
  // Whether a connected channel is also looked at once a day, not only before a post.
  dailyCheck: z.boolean(),
  // The days inside which the provider refuses or flags a repeat of text it already carries. Absent means no window is
  // documented, so only the pool's own minimum gap applies.
  duplicateContentWindowDays: z.int().positive().max(365).optional(),
  // Absent means a mention is written as the plain `@handle`.
  mentionSyntax: mentionSyntaxSchema.optional(),
  maxInFlightSeconds: z.int().positive().max(86_400),
  readBackGapSeconds: z.int().positive().max(86_400),
  maxAttempts: z.int().positive().max(20),
  unverifiedHorizonDays: z.int().positive().max(3_650),
  clockSkewSeconds: z.int().nonnegative().max(3_600),
  quotas: z
    .array(
      z.strictObject({
        name,
        max: z.int().positive().max(10_000),
        windowSeconds: z.int().positive().max(86_400),
      }),
    )
    .max(8)
    .default([]),
  concurrency: z.int().positive().max(1000),
  // The four classes of a refresh failure: only `revoked` disconnects a channel.
  refreshErrorMap: z.record(name, z.enum(["transient", "rate_limited", "config", "revoked"])),
  absentAnswers: z.array(z.strictObject({ status: z.int().min(400).max(599) })).max(8),
  counting: countingRuleSchema,
  // Only an official API is ever used; any other value refuses the manifest.
  apiAccess: z.literal("official"),
  apiVersions: z.array(apiVersionSchema).max(16),
  limits: z.record(name, limitSchema),
  // The only file types the network takes; absent means every type of a kind the capabilities name.
  mediaTypes: z.array(z.string().max(255)).min(1).max(32).optional(),
  // The types that go out moving, which `animatedMaxBytes` covers; a moving file of another type arrives as a still
  // picture, and the composer says so. Absent means every file that moves.
  animationTypes: z.array(z.string().max(255)).min(1).max(8).optional(),
  // Settings whose text the network counts in the text limit of every message, links at their full length.
  settingsInTextLimit: z.array(name).min(1).max(8).optional(),
  // The setting that is the post's content warning, and the one that marks its files as sensitive.
  warningSetting: name.optional(),
  sensitiveSetting: name.optional(),
  // The settings an edit of a published post sends; a change to any other one is refused.
  editSettings: z.array(name).min(1).max(8).optional(),
  // True where the files are uploaded in prepare, so the commit sends none of their bytes.
  filesInPrepare: z.boolean().optional(),
  // How the network draws a post, for the preview.
  look: lookSchema,
});

type ManifestShape = z.infer<typeof manifestShape>;
interface CrossFieldIssue {
  readonly path: string[];
  readonly message: string;
}

function declaredActionIssues(manifest: ManifestShape): CrossFieldIssue[] {
  return (["edit", "delete"] as const).flatMap((action) => {
    if (!manifest.capabilities.includes(action)) return [];
    const issues: CrossFieldIssue[] = [];
    if (manifest.retrySafety[action] === undefined) {
      issues.push({
        path: ["retrySafety", action],
        message: `retrySafety needs the ${action} action that capabilities list`,
      });
    }
    if (manifest.leaseSeconds[action] === undefined) {
      issues.push({
        path: ["leaseSeconds", action],
        message: `leaseSeconds needs the ${action} action that capabilities list`,
      });
    }
    return issues;
  });
}

// The resend rules must not contradict the idempotency the provider offers or the read-back it allows.
function resendIssues({ idempotency, readBackMode, retrySafety }: ManifestShape): CrossFieldIssue[] {
  const issues: CrossFieldIssue[] = [];
  const sameKey = idempotency.resendAfterUnknown === "same_key_in_window";
  if (sameKey && idempotency.mechanism === "none") {
    issues.push({
      path: ["idempotency", "resendAfterUnknown"],
      message: "a resend with the same key needs an idempotency mechanism",
    });
  }
  if (sameKey && idempotency.keyWindowSeconds === 0) {
    issues.push({
      path: ["idempotency", "keyWindowSeconds"],
      message: "a resend with the same key needs a key window above zero",
    });
  }
  if (readBackMode === "E" && sameKey) {
    issues.push({
      path: ["idempotency", "resendAfterUnknown"],
      message: "a provider with no read-back must not resend after an unknown outcome",
    });
  }
  if (retrySafety.commit === "safe" && (idempotency.mechanism === "none" || readBackMode === "E")) {
    issues.push({
      path: ["retrySafety", "commit"],
      message: "a commit can be safe to retry only with an idempotency mechanism and a read-back",
    });
  }
  return issues;
}

function hostSourceIssues({ egressHosts, egressHostSource }: ManifestShape): CrossFieldIssue[] {
  if ((egressHosts === undefined) === (egressHostSource === undefined)) {
    return [
      { path: ["egressHostSource"], message: "declare exactly one of egressHosts and egressHostSource" },
    ];
  }
  return [];
}

function capabilityIssues(manifest: ManifestShape): CrossFieldIssue[] {
  const { capabilities, followUpRoles, refreshErrorMap, limits } = manifest;
  const issues: CrossFieldIssue[] = [];
  if (new Set(capabilities).size !== capabilities.length) {
    issues.push({ path: ["capabilities"], message: "a capability is listed once" });
  }
  if (capabilities.includes("refresh") && Object.keys(refreshErrorMap).length === 0) {
    issues.push({ path: ["refreshErrorMap"], message: "a refresh capability needs refresh error classes" });
  }
  const roles = [
    ["thread", "thread_reply"],
    ["first_comment", "first_comment"],
  ] as const;
  for (const [capability, role] of roles) {
    if (capabilities.includes(capability) && !followUpRoles.includes(role)) {
      issues.push({ path: ["followUpRoles"], message: `${capability} needs the ${role} follow-up role` });
    }
  }
  if (capabilities.includes("mentions_lookup") && manifest.mentionSyntax === undefined) {
    issues.push({
      path: ["mentionSyntax"],
      message: "a mentions_lookup capability needs the mentionSyntax that writes the handles it finds",
    });
  }
  if (capabilities.includes("image") && limits.imageMaxBytes === undefined) {
    issues.push({
      path: ["limits", "imageMaxBytes"],
      message: "an image capability needs an imageMaxBytes limit",
    });
  }
  if (capabilities.includes("video") && limits.videoMaxBytes === undefined) {
    issues.push({
      path: ["limits", "videoMaxBytes"],
      message: "a video capability needs a videoMaxBytes limit",
    });
  }
  return issues;
}

function allowedIssues({ settingsAllowed = {}, providerDefault = {} }: ManifestShape): CrossFieldIssue[] {
  return Object.entries(settingsAllowed).flatMap(([key, allowed]) => {
    const fallback = providerDefault[key];
    return typeof fallback === "string" && allowed.includes(fallback)
      ? []
      : [
          {
            path: ["settingsAllowed", key],
            message: "the default of a setting is one of its allowed values",
          },
        ];
  });
}

function textIssues({ settingsText = {}, providerDefault = {} }: ManifestShape): CrossFieldIssue[] {
  return Object.entries(settingsText).flatMap(([key, { max }]) => {
    const fallback = providerDefault[key];
    return typeof fallback === "string" && fallback.length <= max
      ? []
      : [
          {
            path: ["settingsText", key],
            message: "a text rule names a setting whose default is a text it takes",
          },
        ];
  });
}

function markIssues(manifest: ManifestShape): CrossFieldIssue[] {
  const marks = [
    ["warningSetting", "string"],
    ["sensitiveSetting", "boolean"],
  ] as const;
  return marks.flatMap(([mark, type]) => {
    const key = manifest[mark];
    return key === undefined || typeof manifest.providerDefault?.[key] === type
      ? []
      : [{ path: [mark], message: `${mark} names a setting whose default is a ${type}` }];
  });
}

function versionIssues({ apiVersions }: ManifestShape): CrossFieldIssue[] {
  return apiVersions.flatMap((version, index) =>
    version.sunset !== undefined && version.sunset < version.introduced
      ? [
          {
            path: ["apiVersions", String(index), "sunset"],
            message: "an api version sunsets after it starts",
          },
        ]
      : [],
  );
}

// Zero says one thing only: no description of a file is carried.
function zeroLimitIssues({ limits }: ManifestShape): CrossFieldIssue[] {
  return Object.entries(limits)
    .filter(([key, limit]) => limit.value === 0 && key !== "altTextLength")
    .map(([key]) => ({ path: ["limits", key, "value"], message: "a limit is above zero" }));
}

export const manifestSchema = manifestShape.superRefine((manifest, context) => {
  const issues = [
    ...zeroLimitIssues(manifest),
    ...capabilityIssues(manifest),
    ...versionIssues(manifest),
    ...allowedIssues(manifest),
    ...textIssues(manifest),
    ...markIssues(manifest),
    ...declaredActionIssues(manifest),
    ...resendIssues(manifest),
    ...hostSourceIssues(manifest),
  ];
  for (const issue of issues) {
    context.addIssue({ code: "custom", ...issue });
  }
});

export type Manifest = z.infer<typeof manifestSchema>;

/** The scopes an app is registered and a person is asked for: the manifest's, sorted and space-joined. */
export const scopeSetOf = (manifest: Pick<Manifest, "scopes">): string =>
  [...manifest.scopes].sort().join(" ");
