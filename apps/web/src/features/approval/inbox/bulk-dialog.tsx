import { plural } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { type BulkAnswer, bulkAnswer, type InboxItem } from "@shoutory/core/approval/view-model";
import { useState } from "react";
import { ApiError, outcomeUnknown, request } from "../../../http/client";
import { formatNumber } from "../../../i18n/i18n";
import { keyWords } from "../../../i18n/reason-words";
import { useNeedsServer } from "../../../shell/offline-banner";
import { Button } from "../../../ui/button";
import { Dialog } from "../../../ui/dialog";
import { DirText } from "../../../ui/dir-text";
import { ErrorPanel } from "../../../ui/error-panel";
import { useFormatPrefs } from "../../../ui/localized";

// Before: what will be approved. After: one line per request, because each is decided on its own and one that is
// refused leaves the others approved.
type Phase =
  { at: "ask" } | { at: "busy" } | { at: "failed"; error: ApiError } | { at: "done"; answer: BulkAnswer };

/** What the dialog shows of a request; the all-clients queue passes its own rows. */
type BulkItem = Pick<InboxItem, "request_id" | "preview" | "version_no">;

function Summary({ items }: { items: BulkItem[] }) {
  const { t } = useLingui();
  const prefs = useFormatPrefs();
  return (
    <div className="flex flex-col gap-3" data-testid="approval-bulk-summary">
      <p>
        {t({
          id: "approval.bulk.summary",
          message: plural(items.length, {
            one: "You are about to approve 1 request.",
            other: `You are about to approve ${formatNumber(items.length, prefs)} requests.`,
          }),
        })}
      </p>
      <ul className="flex flex-col gap-1">
        {items.map((item) => (
          <li key={item.request_id} data-testid="approval-bulk-item">
            <DirText>
              {item.preview === "" ? t({ id: "approval.inbox.no_text", message: "(no text)" }) : item.preview}
            </DirText>
            {" · "}
            {t({ id: "approval.bulk.version", message: `version ${formatNumber(item.version_no, prefs)}` })}
          </li>
        ))}
      </ul>
      <p className="text-sm text-text-muted">
        <Trans id="approval.bulk.note">
          Approving does not publish now. Each post goes out at its own time, unless it is held, and each
          request is checked again first: one that changed or was decided meanwhile is skipped and listed
          afterwards.
        </Trans>
      </p>
    </div>
  );
}

function useOutcomeWord(): (row: BulkAnswer["results"][number]) => string {
  const { t } = useLingui();
  return (row) => {
    if (row.outcome === "refused") {
      const said = keyWords(row.reason ?? "")?.message;
      return said ?? t({ id: "approval.reason.refused", message: "This request could not be approved." });
    }
    return {
      approved: t({ id: "approval.bulk.approved", message: "Approved." }),
      recorded: t({
        id: "approval.bulk.recorded",
        message: "Your approval is recorded; the next step decides.",
      }),
      failed: t({
        id: "approval.bulk.item_failed",
        message: "This request could not be approved. Nothing was recorded for it.",
      }),
      not_attempted: t({
        id: "approval.bulk.not_attempted",
        message: "This request was not tried because an earlier one failed.",
      }),
    }[row.outcome];
  };
}

function Results({ items, answer }: { items: BulkItem[]; answer: BulkAnswer }) {
  const word = useOutcomeWord();
  const { t } = useLingui();
  const names = new Map(items.map((item) => [item.request_id, item.preview]));
  const nameOf = (id: string) => names.get(id) || t({ id: "approval.inbox.no_text", message: "(no text)" });
  return (
    <ul className="flex flex-col gap-2" data-testid="approval-bulk-results">
      {answer.results.map((row) => (
        <li key={row.request_id} data-testid="approval-bulk-result" data-outcome={row.outcome}>
          <DirText>{nameOf(row.request_id)}</DirText>
          {": "}
          {word(row)}
        </li>
      ))}
    </ul>
  );
}

export function BulkDialog({
  ws,
  items,
  onClose,
}: {
  ws: string;
  items: BulkItem[];
  onClose: (changed: boolean) => void;
}) {
  const needs = useNeedsServer();
  const [phase, setPhase] = useState<Phase>({ at: "ask" });
  const run = async () => {
    setPhase({ at: "busy" });
    try {
      const body = { request_ids: items.map((item) => item.request_id) };
      const path = `/api/v1/workspaces/${ws}/approval-requests/bulk-approve`;
      setPhase({ at: "done", answer: await request(bulkAnswer, path, { method: "POST", body }) });
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      setPhase({ at: "failed", error });
    }
  };
  const done = phase.at === "done";
  return (
    <Dialog
      isOpen
      locked={phase.at === "busy"}
      onOpenChange={(open) => !open && onClose(done)}
      title={<Trans id="approval.bulk.title">Approve selected requests</Trans>}
    >
      {phase.at === "done" ? <Results items={items} answer={phase.answer} /> : <Summary items={items} />}
      {phase.at === "failed" ? (
        <ErrorPanel
          focusOnMount
          error={phase.error}
          what={<Trans id="approval.bulk.failed.what">We could not approve the requests</Trans>}
          // Where the answer was lost, some may have been approved: the list is what says.
          meaning={
            outcomeUnknown(phase.error) ? (
              <Trans id="approval.bulk.failed.meaning">Check the list and try again.</Trans>
            ) : undefined
          }
        />
      ) : null}
      <div className="flex flex-wrap justify-end gap-3">
        <Button
          data-testid="approval-bulk-close"
          onPress={() => onClose(done)}
          aria-disabled={phase.at === "busy"}
        >
          {done ? (
            <Trans id="approval.bulk.close">Close</Trans>
          ) : (
            <Trans id="approval.bulk.cancel">Cancel</Trans>
          )}
        </Button>
        {done ? null : (
          <Button
            rank="primary"
            data-testid="approval-bulk-confirm"
            busy={phase.at === "busy"}
            onPress={() => void run()}
            {...(phase.at === "busy" ? { "aria-disabled": true as const } : needs)}
          >
            <Trans id="approval.bulk.confirm">Approve</Trans>
          </Button>
        )}
      </div>
    </Dialog>
  );
}
