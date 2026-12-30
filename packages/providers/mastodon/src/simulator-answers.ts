// The members a real instance answers with (recorded on version 5.0.4, 2026-12-29), holding made-up values.

const ACCOUNT_ID = "109000000000000001";

const PICTURE = "https://files.social.example/thumbnail.png";
const AVATAR = "https://files.example.test/avatar.png";
const DATE = "2026-11-24T00:00:00.000Z";

const approval = (automatic: readonly string[]) => ({ automatic, manual: [], current_user: "denied" });

export const accountBody = {
  id: ACCOUNT_ID,
  username: "sim",
  acct: "sim",
  display_name: "Simulated Account",
  locked: false,
  bot: false,
  discoverable: null as boolean | null,
  indexable: false,
  group: false,
  created_at: DATE,
  note: "",
  url: "https://social.example/@sim",
  uri: "https://social.example/users/sim",
  avatar: AVATAR,
  avatar_static: AVATAR,
  avatar_description: "",
  header: PICTURE,
  header_static: PICTURE,
  header_description: "",
  followers_count: 0,
  following_count: 0,
  statuses_count: 0,
  last_status_at: "2026-11-24",
  hide_collections: null as boolean | null,
  show_media: true,
  show_media_replies: true,
  show_featured: true,
  noindex: false,
  feature_approval: approval([]),
  emojis: [],
  roles: [],
  fields: [] as { name: string; value: string; verified_at: string }[],
};

const contactAccount = {
  ...accountBody,
  discoverable: true,
  indexable: true,
  hide_collections: false,
  feature_approval: approval(["public"]),
  fields: [{ name: "Site", value: "https://social.example", verified_at: DATE }],
};

export interface StatusAnswer {
  readonly id: string;
  readonly text: string;
  readonly replyToId: string | undefined;
  readonly visibility: string;
  readonly editedAt: string | null;
  readonly media: readonly unknown[];
  readonly host: string | undefined;
}

// A deleted status is answered with its plain `text`, any other with its HTML `content`.
export function statusAnswer(status: StatusAnswer, holds: "content" | "text") {
  const url = `http://${status.host}/@sim/${status.id}`;
  return {
    id: status.id,
    created_at: DATE,
    in_reply_to_id: status.replyToId ?? null,
    in_reply_to_account_id: status.replyToId === undefined ? null : ACCOUNT_ID,
    sensitive: false,
    spoiler_text: "",
    visibility: status.visibility,
    language: "en",
    uri: url,
    url,
    replies_count: 0,
    reblogs_count: 0,
    favourites_count: 0,
    quotes_count: 0,
    edited_at: status.editedAt,
    favourited: false,
    reblogged: false,
    muted: false,
    bookmarked: false,
    pinned: false,
    ...(holds === "text" ? { text: status.text } : { content: `<p>${status.text}</p>` }),
    filtered: [],
    reblog: null,
    application: { name: "Simulated app", website: null },
    account: accountBody,
    media_attachments: status.media,
    mentions: [],
    tags: [],
    emojis: [],
    tagged_collections: [],
    quote: null,
    card: null,
    poll: null,
    quote_approval: approval([]),
  };
}

const ruleText = (text: string, hint: string) => ({ text, hint });
// One locale is a plain word and one has a hyphen, as Mastodon's locales do.
const RULES = [
  {
    id: "1",
    text: "Be kind.",
    hint: "To everyone.",
    translations: {
      de: ruleText("Sei nett.", "Zu allen."),
      es: ruleText("Se amable.", "Con todos."),
      fr: ruleText("Soyez aimables.", "Avec tous."),
      nl: ruleText("Wees aardig.", "Voor iedereen."),
      ru: ruleText("Bud dobrym.", "Ko vsem."),
      "pt-BR": ruleText("Seja gentil.", "Com todos."),
    },
  },
];

const access = { local: "public", remote: "public" };

const describedBy = (host: string | undefined) => ({
  domain: host,
  title: "Simulated instance",
  source_url: "https://github.com/mastodon/mastodon",
  description: "A simulated instance.",
  usage: { users: { active_month: 1 } },
  thumbnail: {
    url: PICTURE,
    blurhash: "UeKUpF",
    versions: { "@1x": PICTURE, "@2x": PICTURE },
    description: "",
  },
  icon: [{ src: PICTURE, size: "36x36" }],
  languages: ["en"],
  registrations: {
    enabled: true,
    approval_required: false,
    reason_required: false,
    message: null,
    min_age: 16,
    url: null,
    oauth: true,
  },
  api_versions: { mastodon: 6 },
  wrapstodon: 2026,
  contact: { email: "admin@social.example", account: contactAccount },
  rules: RULES,
});

const ACCOUNT_LIMITS = {
  max_display_name_length: 30,
  max_note_length: 500,
  max_avatar_description_length: 1500,
  max_header_description_length: 1500,
  max_featured_tags: 10,
  max_pinned_statuses: 5,
  max_profile_fields: 4,
  profile_field_name_limit: 255,
  profile_field_value_limit: 255,
};

const configurationOf = (base: string) => ({
  urls: {
    streaming: base,
    status: base,
    about: `${base}/about`,
    privacy_policy: `${base}/privacy-policy`,
    terms_of_service: `${base}/terms-of-service`,
  },
  vapid: { public_key: "simulated-vapid-public-key" },
  accounts: ACCOUNT_LIMITS,
  polls: { max_options: 4, max_characters_per_option: 50, min_expiration: 300, max_expiration: 2_629_746 },
  translation: { enabled: false },
  timelines_access: { live_feeds: access, hashtag_feeds: access, trending_link_feeds: access },
  limited_federation: false,
  collections: { max_items: 25, max_name_length: 40, max_description_length: 100 },
});

// Everything of `GET /api/v2/instance` but the version and the limits, which a test sets.
export const instanceAnswer = (host: string | undefined) => ({
  described: describedBy(host),
  configuration: configurationOf(`http://${host}`),
});

// The members of the discovery document beside its three endpoints and the challenge methods, which a test sets.
export const discoveryExtras = (issuer: string) => ({
  userinfo_endpoint: `${issuer}/oauth/userinfo`,
  scopes_supported: ["read", "write", "profile"],
  response_types_supported: ["code"],
  response_modes_supported: ["query", "fragment", "form_post"],
  grant_types_supported: ["authorization_code", "client_credentials"],
  token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post"],
  service_documentation: "https://docs.joinmastodon.org/",
  app_registration_endpoint: `${issuer}/api/v1/apps`,
  prompt_values_supported: ["login"],
});
