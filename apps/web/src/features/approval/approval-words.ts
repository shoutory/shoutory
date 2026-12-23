import { useLingui } from "@lingui/react/macro";
import type { DecideReason, InboxItem, RequestAnswer } from "@shoutory/core/approval/view-model";

type Kind = InboxItem["kind"];

/** What a request asks for, in the words of the screens. */
export function useKindWord(): (kind: Kind) => string {
  const { t } = useLingui();
  return (kind) =>
    ({
      publish: t({ id: "approval.kind.publish", message: "Publish" }),
      edit: t({ id: "approval.kind.edit", message: "Edit of a published post" }),
      delete: t({ id: "approval.kind.delete", message: "Delete of a published post" }),
      budget: t({ id: "approval.kind.budget", message: "Agent over its daily limit" }),
    })[kind];
}

/** The state of a request; a rejection ends in `changes_requested` with its own reason. */
export function useStateWord(): (state: RequestAnswer["state"], closedReason: string | null) => string {
  const { t } = useLingui();
  return (state, closedReason) => {
    if (state === "changes_requested" && closedReason === "rejected") {
      return t({ id: "approval.state.rejected", message: "Rejected" });
    }
    return {
      open: t({ id: "approval.state.open", message: "Waiting for approval" }),
      approved: t({ id: "approval.state.approved", message: "Approved" }),
      changes_requested: t({ id: "approval.state.changes_requested", message: "Changes requested" }),
      withdrawn: t({ id: "approval.state.withdrawn", message: "Withdrawn" }),
      invalidated: t({ id: "approval.state.invalidated", message: "No longer valid" }),
      no_eligible_approver: t({ id: "approval.state.no_approver", message: "No one can approve" }),
    }[state];
  };
}

/** Why the caller may not decide now, as the server's reason names it. */
export function useReasonWord(): (reason: DecideReason) => string {
  const { t } = useLingui();
  return (reason) =>
    ({
      request_not_open: t({ id: "approval.reason.not_open", message: "This request is closed." }),
      already_decided: t({
        id: "approval.reason.already_decided",
        message: "This request is already decided.",
      }),
      own_post: t({
        id: "approval.reason.own_post",
        message: "You wrote this post or sent it for approval, so another approver must review it.",
      }),
      not_in_step: t({
        id: "approval.reason.not_in_step",
        message: "This step is for other approvers.",
      }),
      role_lost: t({
        id: "approval.reason.role_lost",
        message: "You no longer hold the role this step needs.",
      }),
      stale: t({
        id: "approval.reason.stale",
        message: "This post changed after it was submitted. Review the new version.",
      }),
    })[reason];
}

const AS_REASON: Readonly<Record<string, DecideReason>> = {
  stale_version: "stale",
  self_approval_forbidden: "own_post",
  already_decided: "already_decided",
  not_in_step: "not_in_step",
  role_lost: "role_lost",
  request_not_open: "request_not_open",
};

/** The reason a bulk result or a refused decision names; an unknown reason reads as a plain refusal. */
export function useRefusalWord(): (reason: string | undefined) => string {
  const { t } = useLingui();
  const reasonWord = useReasonWord();
  return (reason) => {
    const known = reason === undefined ? undefined : AS_REASON[reason];
    if (known !== undefined) return reasonWord(known);
    if (reason === "one_decider") {
      return t({
        id: "approval.reason.one_decider",
        message: "You or your app already decided this request, so another approver must decide.",
      });
    }
    if (reason === "edit_window_closed") {
      return t({
        id: "approval.reason.window_closed",
        message: "The network no longer allows this edit, so it cannot be approved.",
      });
    }
    if (reason === "delete_window_closed") {
      return t({
        id: "approval.reason.delete_window_closed",
        message: "The network no longer allows this delete, so it cannot be approved.",
      });
    }
    if (reason === "capability_missing") {
      return t({
        id: "approval.reason.capability_missing",
        message: "A channel on this post can no longer do this, so it cannot be approved.",
      });
    }
    return t({ id: "approval.reason.refused", message: "This request could not be approved." });
  };
}

/** A post type in words; one the screen has no word for reads as a plain post. */
export function usePostTypeWord(): (type: string) => string {
  const { t } = useLingui();
  const words: Record<string, string> = {
    text: t({ id: "approval.type.text", message: "Text" }),
    image: t({ id: "approval.type.image", message: "One image" }),
    multi_image: t({ id: "approval.type.multi_image", message: "Several images" }),
    video: t({ id: "approval.type.video", message: "Video" }),
    document: t({ id: "approval.type.document", message: "Document" }),
    article: t({ id: "approval.type.article", message: "Article" }),
    reel: t({ id: "approval.type.reel", message: "Reel" }),
    story: t({ id: "approval.type.story", message: "Story" }),
    event: t({ id: "approval.type.event", message: "Event" }),
    offer: t({ id: "approval.type.offer", message: "Offer" }),
  };
  const fallback = t({ id: "approval.type.other", message: "Post" });
  return (type) => words[type] ?? fallback;
}

/** A language tag as its name in the language of the screen; a tag the browser cannot name reads as the tag. */
export function useLanguageName(): (tag: string) => string {
  const { i18n } = useLingui();
  return (tag) => {
    try {
      return new Intl.DisplayNames([i18n.locale], { type: "language" }).of(tag) ?? tag;
    } catch (error) {
      if (error instanceof RangeError) return tag;
      throw error;
    }
  };
}

/** A setting key shown as words until a manifest carries labels: `link_preview` reads "Link preview". */
export function humaniseKey(key: string): string {
  const words = key.replaceAll(/[_-]+/g, " ").trim();
  return words === "" ? key : words.charAt(0).toUpperCase() + words.slice(1);
}
