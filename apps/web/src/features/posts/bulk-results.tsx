import { plural } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { useEffect, useRef } from "react";
import { type ApiError, outcomeUnknown } from "../../http/client";
import { formatNumber } from "../../i18n/i18n";
import { changeCopy } from "../../settings/member-actions";
import { Button } from "../../ui/button";
import { DirText } from "../../ui/dir-text";
import { ErrorPanel } from "../../ui/error-panel";
import { useFormatPrefs } from "../../ui/localized";
import type { Bulk, Outcome } from "./use-bulk";

function useReasonWords(): Readonly<Record<string, string>> {
  const { t } = useLingui();
  return {
    post_not_scheduled: t({ id: "posts.bulk.no_time", message: "It has no coming time to move" }),
    version_changed: t({ id: "posts.bulk.changed", message: "It changed since you loaded it" }),
    approval_reset_needs_confirm: t({ id: "posts.bulk.covered", message: "It needs approval again" }),
    in_the_past: t({ id: "posts.bulk.past", message: "The new time is in the past" }),
    local_time_nonexistent: t({
      id: "posts.bulk.no_such_time",
      message: "The clocks skip that time on the new day",
    }),
    local_time_ambiguous: t({
      id: "posts.bulk.twice",
      message: "That time happens twice on the new day",
    }),
    held_by_restore: t({ id: "posts.bulk.restore", message: "It is held after a restore" }),
    held_by_client: t({ id: "posts.bulk.held", message: "A client holds it" }),
    post_in_flight: t({ id: "posts.bulk.in_flight", message: "It is being published" }),
    post_unknown_state: t({
      id: "posts.bulk.unknown",
      message: "We cannot tell whether it was published",
    }),
    post_published: t({ id: "posts.bulk.published", message: "Part of it is published" }),
    recurrence_template: t({ id: "posts.bulk.template", message: "A repeating schedule uses it" }),
    post_label_cap: t({ id: "posts.bulk.label_cap", message: "It already has too many labels" }),
    forbidden: t({ id: "posts.bulk.forbidden", message: "You may not change this one" }),
    publish_resolve_needed: t({ id: "posts.bulk.forbidden", message: "You may not change this one" }),
    not_found: t({ id: "posts.bulk.not_found", message: "It is no longer there" }),
    nothing_to_undo: t({ id: "posts.bulk.nothing_to_undo", message: "There is nothing to undo" }),
    undo_expired: t({ id: "posts.bulk.undo_expired", message: "The ten minutes have passed" }),
  };
}

// Why an undone post came back as a draft.
function useGoneWords(): Readonly<Record<string, string>> {
  const { t } = useLingui();
  return {
    slot_taken: t({ id: "posts.bulk.slot_gone", message: "Back as a draft: its slot was taken" }),
    time_passed: t({ id: "posts.bulk.time_gone", message: "Back as a draft: its time has passed" }),
    approval_ended: t({
      id: "posts.bulk.approval_gone",
      message: "Back as a draft: the approval it waited for has ended",
    }),
    no_approver: t({
      id: "posts.bulk.approver_gone",
      message: "Back as a draft: nobody can approve it now",
    }),
  };
}

function useOutcomeWords(): (row: Outcome) => string {
  const { t } = useLingui();
  const reasons = useReasonWords();
  const gone = useGoneWords();
  return (row) => {
    if (row.outcome === "refused") {
      return reasons[row.reason ?? ""] ?? t({ id: "posts.bulk.refused", message: "Not changed. Try again" });
    }
    const lost = gone[row.gone ?? ""];
    if (lost !== undefined) return lost;
    if (row.restored === "needs_approval")
      return t({ id: "posts.bulk.back_review", message: "Back, waiting for approval" });
    if (row.restored === "restored_as_draft")
      return t({ id: "posts.bulk.back_draft", message: "Back as a draft" });
    return t({ id: "posts.bulk.done", message: "Done" });
  };
}

function Offer({ bulk }: { bulk: Bulk }) {
  const { t } = useLingui();
  const shown = formatNumber(bulk.undoable, useFormatPrefs());
  return (
    <div className="flex flex-wrap items-center gap-3">
      <p>
        {t({
          id: "posts.bulk.deleted",
          message: plural(bulk.undoable, {
            one: "1 post deleted. You can undo this for ten minutes.",
            other: `${shown} posts deleted. You can undo this for ten minutes.`,
          }),
        })}
      </p>
      <Button data-testid="bulk-undo" busy={bulk.busy} onPress={() => void bulk.undo()}>
        <Trans id="posts.bulk.undo">Undo</Trans>
      </Button>
    </div>
  );
}

// A refusal says its own words; only a call whose end nobody knows sends the person to check the list.
function Failed({ error }: { error: ApiError }) {
  const unknown = {
    what: <Trans id="posts.bulk.failed.what">We could not tell what happened</Trans>,
    meaning: <Trans id="posts.bulk.failed.meaning">Check the list, then try again.</Trans>,
  };
  return <ErrorPanel focusOnMount error={error} {...(outcomeUnknown(error) ? unknown : changeCopy(error))} />;
}

/** What happened to each post of the last call, and the undo while it is offered. */
export function BulkResults({ bulk }: { bulk: Bulk }) {
  const words = useOutcomeWords();
  const { t } = useLingui();
  const noText = t({ id: "posts.row.no_text", message: "No text yet" });
  const answer = useRef<HTMLDivElement>(null);
  // A delete takes the bar away with the focus in it, so the focus goes to what the delete answered.
  useEffect(() => {
    if (bulk.deletes > 0) answer.current?.focus();
  }, [bulk.deletes]);
  return (
    <div ref={answer} tabIndex={-1} data-testid="bulk-answer" className="flex flex-col gap-3">
      {bulk.failed ? <Failed error={bulk.failed} /> : null}
      {bulk.undoable > 0 ? <Offer bulk={bulk} /> : null}
      <div role="status">
        {bulk.outcomes.length > 0 ? (
          <ul data-testid="bulk-results" className="flex flex-col gap-1 text-sm">
            {bulk.outcomes.map((row) => (
              <li key={row.post_id}>
                <DirText>{row.name ?? noText}</DirText>: {words(row)}
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    </div>
  );
}
