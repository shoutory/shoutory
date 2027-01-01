// The write routes of the app that have no twin on the public API, one reason for each family. A route that needs a
// fresh proof of the person, or that a reviewer's link reaches, says so in the registry and needs no family.
const WS = "/api/v1/workspaces/:workspace_id";
const ORG = "/api/v1/organizations/:organization_id";
const under = (...prefixes: string[]) =>
  new RegExp(`^[A-Z]+ (${prefixes.join("|")})(/|$)`.replaceAll(":", "\\:"));
const exactly = (...routes: string[]) => new RegExp(`^(${routes.join("|")})$`.replaceAll(":", "\\:"));
const planning = (...names: string[]) => under(...names.map((name) => `${WS}/${name}`));

export interface Family {
  readonly name: string;
  readonly reason: string;
  readonly match: RegExp;
}

export const APP_ONLY: readonly Family[] = [
  {
    name: "signing in",
    reason: "the protocol of signing in and of a browser's session, which a key never has",
    match: under("/api/auth"),
  },
  {
    name: "unsubscribe",
    reason: "one click from a mail, where the link is the credential",
    match: under("/api/v1/unsubscribe"),
  },
  {
    name: "own account",
    reason: "a person's own account, memberships and what they are told",
    match: new RegExp(
      `^[A-Z]+ (/api/me|/api/v1/me|/api/v1/invitations|/api/v1/organization-invitations|${WS}/notifications|` +
        `${WS}/notification-preferences|${WS}/members/me)(/|$)|^POST /api/v1/(workspaces|organizations)$`,
    ),
  },
  { name: "running the server", reason: "the operator's own screens", match: under("/api/v1/admin") },
  {
    name: "writing assistant",
    reason: "asked for by a person while writing; an agent brings a model of its own",
    match: under(`${WS}/ai/writing`),
  },
  {
    name: "administration",
    reason: "who and what a workspace works with, set up by a person",
    match: new RegExp(
      `^[A-Z]+ (/api/v1/api-keys|/api/v1/oauth-apps|${ORG}|${WS}/(ai(?!/writing)|approval-policy|archive|unarchive|brand-kit|branding|channels|` +
        `connect|invitations|link-shortener|members(?!/me/)|notes|notification-targets|oauth-apps|portal|restore-hold|` +
        `share-links))(/|$)|^PATCH ${WS}$`,
    ),
  },
  {
    name: "planning",
    reason:
      "planning a person sets up on screen: queues, labels, campaigns, feeds, imports and what is reused",
    match: planning(
      "campaigns",
      "comments",
      "evergreen-pools",
      "hashtag-groups",
      "ideas",
      "imports",
      "labels",
      "media",
      "recurrence-rules",
      "rss-feeds",
      "snippets",
      "templates",
      "utm-presets",
      "posts/:post_id/campaign",
      "posts/:post_id/comments",
      "posts/:post_id/labels",
    ),
  },
  {
    name: "a queue's own life",
    reason: "making, changing and pausing a queue is planning a person sets up on screen",
    match: exactly(
      `POST ${WS}/queues`,
      `(PUT|DELETE) ${WS}/queues/:queue_id`,
      `POST ${WS}/queues/:queue_id/(pause|resume)`,
    ),
  },
  {
    name: "approval by people",
    reason: "an approval is a person's own act, taken on screen",
    match: under(`${WS}/approval-requests`),
  },
  {
    name: "judgement on one post",
    reason: "a person's judgement on one post, made with the post in front of them",
    match: exactly(
      `POST ${WS}/posts/:post_id/(approval-ask/cancel|duplicate|release|reschedule|save)`,
      `POST ${WS}/posts/:post_id/versions/:version_id/restore`,
      `POST ${WS}/operations/:operation_id/(cancel|resolutions)`,
    ),
  },
  {
    name: "undo",
    reason: "takes back a click made on screen, inside the minutes the screen offers it",
    match: exactly(`POST ${WS}/post-bulk/undo`),
  },
  {
    name: "late posts",
    reason: "what was due while a channel was away goes out only on a person's word, for the sends they saw",
    match: exactly(`POST ${WS}/post-bulk/(late-move|drop)`),
  },
];
