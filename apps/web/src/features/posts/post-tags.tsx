import type { ReactNode } from "react";
import type { IconName } from "../../ui/icon";
import { StatusTag, type Tone } from "../../ui/tag";
import type { HeadlineKey, WordKey } from "./post-facts";

type Look = readonly [Tone, IconName];

const DONE: Look = ["success", "done"];
const SCHEDULED: Look = ["info", "scheduled"];
const WORKING: Look = ["info", "working"];
const WAITING: Look = ["attention", "waiting"];
const PAUSED: Look = ["attention", "paused"];
const ATTENTION: Look = ["attention", "attention"];
const FAILED: Look = ["danger", "failed"];
const DRAFT: Look = ["neutral", "draft"];
const REMOVED: Look = ["neutral", "removed"];
const OFF: Look = ["neutral", "off"];
const UNKNOWN: Look = ["neutral", "unknown"];

/** How a post's own status is drawn. */
export const HEADLINE_LOOKS: Record<HeadlineKey, Look> = {
  needs_attention: ATTENTION,
  publishing: WORKING,
  scheduled: SCHEDULED,
  published: DONE,
  published_not_live: ATTENTION,
  partially_published: ATTENTION,
  failed: FAILED,
  missed: FAILED,
  removing: WORKING,
  removed: REMOVED,
  draft: DRAFT,
  in_review: WAITING,
  changes_requested: ATTENTION,
  rejected: FAILED,
  no_approver: ATTENTION,
  approved: DONE,
  archived: ["neutral", "archived"],
  unknown: UNKNOWN,
};

/** How one channel's word of a post is drawn. */
const WORD_LOOKS: Record<WordKey, Look> = {
  draft: DRAFT,
  pending: SCHEDULED,
  waiting_turn: SCHEDULED,
  awaiting_approval: WAITING,
  on_hold: PAUSED,
  held_restore: PAUSED,
  claimed: WORKING,
  processing: WORKING,
  dispatching: WORKING,
  provider_accepted: WORKING,
  retry_wait: WORKING,
  paused: PAUSED,
  blocked_reconnect: ATTENTION,
  unknown_external_state: ATTENTION,
  reconciling: WORKING,
  needs_human: ATTENTION,
  needs_human_past_due: ATTENTION,
  unverified: ATTENTION,
  published: DONE,
  published_draft_delivered: DONE,
  published_scheduled: SCHEDULED,
  sending_parts: WORKING,
  failed: FAILED,
  cancelled: OFF,
  missed: FAILED,
  superseded_after_unknown_outcome: OFF,
  edit_pending: WORKING,
  edit_failed: FAILED,
  edit_missed: FAILED,
  delete_failed: FAILED,
  delete_missed: FAILED,
  removal_pending: WORKING,
  removed_at_provider: REMOVED,
  removal_unknown: ATTENTION,
  removal_reported: REMOVED,
  unknown: UNKNOWN,
};

type Marks = { readonly [data: `data-${string}`]: string | undefined };
type Words = Marks & { children: ReactNode };

export function HeadlineTag({ status, ...rest }: Words & { status: HeadlineKey }) {
  const [tone, mark] = HEADLINE_LOOKS[status];
  return <StatusTag {...rest} tone={tone} mark={mark} />;
}

export function WordTag({ word, ...rest }: Words & { word: WordKey }) {
  const [tone, mark] = WORD_LOOKS[word];
  return <StatusTag {...rest} tone={tone} mark={mark} />;
}
