import { Trans, useLingui } from "@lingui/react/macro";
import {
  type DecideAnswer,
  decideAnswer,
  decideInput,
  type RequestAnswer,
} from "@shoutory/core/approval/view-model";
import { type ReactNode, useState } from "react";
import { z } from "zod";
import { readZone } from "../../../account/prefs";
import { useStepUp } from "../../../auth/step-up";
import { ApiError, request } from "../../../http/client";
import { formatNumber } from "../../../i18n/i18n";
import { useNeedsServer } from "../../../shell/offline-banner";
import { Button } from "../../../ui/button";
import { Dialog } from "../../../ui/dialog";
import { ErrorPanel } from "../../../ui/error-panel";
import { LocalizedDateTime, useFormatPrefs } from "../../../ui/localized";
import { TextArea } from "../../../ui/text-area";
import { useReasonWord, useRefusalWord } from "../approval-words";

// What a person does to one request. Every action waits for the server's answer before the screen changes; a decision
// that lost a race (someone decided first, the request closed) is told as such and the screen reads the request again.
const anyAnswer = z.unknown();
const budgetAnswer = z.object({ outcome: z.enum(["approved", "rejected"]) });
type Act = "approve" | "request_changes" | "reject" | "undo" | "withdraw" | "override";

interface Props {
  ws: string;
  view: RequestAnswer;
  /** `changed`: the request moved, so the screen reads it again; `said` is what to tell the person. */
  onDone: (said: ReactNode, changed: boolean) => void;
}

type Done = DecideAnswer["outcome"] | "override" | "undo" | "withdraw";

// The call of one action; its answer names what to tell the person.
async function send(
  act: Act,
  base: string,
  note: string | undefined,
  stepUp: ReturnType<typeof useStepUp>,
  budget: string | null,
): Promise<Done> {
  if (budget !== null && (act === "approve" || act === "reject")) {
    const answer = await stepUp(() =>
      request(budgetAnswer, budget, {
        method: "POST",
        body: { decision: act },
        idempotencyKey: crypto.randomUUID(),
      }),
    );
    return answer.outcome;
  }
  if (act === "approve" || act === "request_changes" || act === "reject") {
    const body = decideInput.parse({ decision: act, note: note || undefined });
    const answer = await request(decideAnswer, `${base}/decide`, {
      method: "POST",
      body,
      idempotencyKey: crypto.randomUUID(),
    });
    return answer.outcome;
  }
  if (act === "override") {
    const body = { reason: note ?? "" };
    await stepUp(() => request(anyAnswer, `${base}/override`, { method: "POST", body }));
    return act;
  }
  await request(anyAnswer, `${base}/${act}`, { method: "POST" });
  return act;
}

function useSaid(view: RequestAnswer): (done: Done) => string {
  const { t } = useLingui();
  const n = formatNumber(view.version_no, useFormatPrefs());
  return (done) =>
    ({
      approved:
        view.kind === "delete"
          ? t({ id: "approval.done.approved_delete", message: "Approved." })
          : t({ id: "approval.done.approved", message: `Approved version ${n}.` }),
      recorded: t({
        id: "approval.done.recorded",
        message: "Your approval is recorded. The next step decides.",
      }),
      rejected: t({ id: "approval.done.rejected", message: "Rejected. The author can read your note." }),
      changes_requested: t({
        id: "approval.done.changes",
        message: "Changes requested. The author can read your note.",
      }),
      stale_version: t({
        id: "approval.done.stale",
        message: "This post changed after it was submitted, so nothing was recorded. Review the new version.",
      }),
      override: t({
        id: "approval.done.override",
        message: "Approved without the approvers. Your reason is on the record.",
      }),
      undo: t({
        id: "approval.done.undo",
        message: "Your approval is taken back. Every approver decides again from step 1.",
      }),
      withdraw: t({ id: "approval.done.withdraw", message: "The request is withdrawn." }),
    })[done];
}

function useAct({ ws, view, onDone }: Props) {
  const stepUp = useStepUp();
  const said = useSaid(view);
  const [busy, setBusy] = useState<Act | null>(null);
  const [failed, setFailed] = useState<ApiError | null>(null);
  const base = `/api/v1/workspaces/${ws}/approval-requests/${view.request_id}`;
  const budget =
    view.kind === "budget" ? `/api/v1/workspaces/${ws}/budget-requests/${view.request_id}/decide` : null;
  const run = async (act: Act, note?: string): Promise<boolean> => {
    setBusy(act);
    setFailed(null);
    try {
      onDone(said(await send(act, base, note, stepUp, budget)), true);
      return true;
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      setFailed(error);
      if (error.status === 409) onDone(null, true);
      return false;
    } finally {
      setBusy(null);
    }
  };
  return { busy, failed, run };
}

function Failure({ error }: { error: ApiError }) {
  const refusalWord = useRefusalWord();
  const lost = error.status === 409;
  const reason = error.details?.reason;
  return (
    <ErrorPanel
      focusOnMount
      error={error}
      what={
        lost ? (
          <Trans id="approval.fail.lost.what">This request changed before your answer arrived</Trans>
        ) : (
          <Trans id="approval.fail.what">We could not record your answer</Trans>
        )
      }
      meaning={
        lost || reason !== undefined ? (
          refusalWord(reason)
        ) : (
          <Trans id="approval.fail.meaning">Nothing was recorded. Try again.</Trans>
        )
      }
    />
  );
}

type DialogSpec = {
  act: "request_changes" | "reject" | "undo" | "withdraw" | "override";
  title: ReactNode;
  impact: ReactNode;
  confirm: ReactNode;
  field?: string;
};

function useSpecs(view: RequestAnswer): Record<DialogSpec["act"], DialogSpec> {
  const { t } = useLingui();
  const until = view.undo_until === null ? null : new Date(view.undo_until);
  return {
    request_changes: {
      act: "request_changes",
      title: <Trans id="approval.changes.title">Request changes</Trans>,
      impact: (
        <Trans id="approval.changes.impact">
          The request closes and the post goes back to its author with your note. It needs a new request to be
          approved.
        </Trans>
      ),
      confirm: <Trans id="approval.changes.confirm">Request changes</Trans>,
      field: t({ id: "approval.changes.note", message: "What should change" }),
    },
    reject: {
      act: "reject",
      title: <Trans id="approval.reject.title">Reject</Trans>,
      impact: (
        <Trans id="approval.reject.impact">
          The request closes as rejected and the author can read your note. The post does not publish.
        </Trans>
      ),
      confirm: <Trans id="approval.reject.confirm">Reject</Trans>,
      field: t({ id: "approval.reject.note", message: "Why you are rejecting it" }),
    },
    undo: {
      act: "undo",
      title: <Trans id="approval.undo.title">Undo your approval</Trans>,
      impact: (
        <>
          {until === null ? null : (
            <>
              <Trans id="approval.undo.until">You can undo until</Trans>{" "}
              <LocalizedDateTime value={until} timeZone={readZone()} />.{" "}
            </>
          )}
          <Trans id="approval.undo.impact">
            The request opens again at step 1 and every approver decides again.
          </Trans>
        </>
      ),
      confirm: <Trans id="approval.undo.confirm">Undo my approval</Trans>,
    },
    withdraw: {
      act: "withdraw",
      title: <Trans id="approval.withdraw.title">Withdraw this request</Trans>,
      impact: (
        <Trans id="approval.withdraw.impact">
          The request closes and the post is not published. It needs a new request before it can go out.
          Nothing is deleted.
        </Trans>
      ),
      confirm: <Trans id="approval.withdraw.confirm">Withdraw</Trans>,
    },
    override: {
      act: "override",
      title: <Trans id="approval.override.title">Publish without approval</Trans>,
      impact: (
        <Trans id="approval.override.impact">
          This approves the request for the approvers and lets the post go out at its time. Your name and your
          reason stay on the record. You will be asked for your password or code again.
        </Trans>
      ),
      confirm: <Trans id="approval.override.confirm">Publish without approval</Trans>,
      field: t({ id: "approval.override.reason", message: "Reason" }),
    },
  };
}

function ActionDialog({
  spec,
  busy,
  onRun,
  onClose,
}: {
  spec: DialogSpec;
  busy: boolean;
  onRun: (note: string) => Promise<boolean>;
  onClose: () => void;
}) {
  const needs = useNeedsServer();
  const [note, setNote] = useState("");
  const missing = spec.field !== undefined && note.trim() === "";
  return (
    <Dialog isOpen locked={busy} onOpenChange={(open) => !open && onClose()} title={spec.title}>
      <p data-testid="approval-impact">{spec.impact}</p>
      {spec.field === undefined ? null : (
        <TextArea label={spec.field} testId="approval-note" value={note} onChange={setNote} isRequired />
      )}
      <div className="flex flex-wrap justify-end gap-3">
        <Button data-testid="approval-dialog-cancel" onPress={onClose}>
          <Trans id="approval.dialog.cancel">Cancel</Trans>
        </Button>
        <Button
          data-testid="approval-dialog-confirm"
          busy={busy}
          onPress={() => void onRun(note.trim()).then((ok) => ok && onClose())}
          {...(busy || missing || "aria-disabled" in needs
            ? { "aria-disabled": true as const, ...("reason" in needs ? { reason: needs.reason } : {}) }
            : {})}
        >
          {spec.confirm}
        </Button>
      </div>
    </Dialog>
  );
}

export function ActionBar(props: Props) {
  const reasonWord = useReasonWord();
  const { view } = props;
  const act = useAct(props);
  const needs = useNeedsServer();
  const specs = useSpecs(view);
  const [open, setOpen] = useState<DialogSpec["act"] | null>(null);
  const decide = view.can_decide;
  const why = view.decide_reason === null ? undefined : reasonWord(view.decide_reason);
  const gate = (allowed: boolean) =>
    allowed && !("aria-disabled" in needs)
      ? {}
      : { "aria-disabled": true as const, ...(why && !allowed ? { reason: why } : needs) };
  return (
    <div className="flex flex-col gap-3" data-testid="approval-actions">
      <div className="flex flex-wrap items-start gap-3">
        <Button
          data-testid="approval-approve"
          busy={act.busy === "approve"}
          onPress={() => void act.run("approve")}
          {...gate(decide)}
        >
          <Trans id="approval.approve">Approve</Trans>
        </Button>
        {view.kind === "budget" ? null : (
          <Button
            data-testid="approval-request-changes"
            onPress={() => setOpen("request_changes")}
            {...gate(decide)}
          >
            <Trans id="approval.changes.button">Request changes</Trans>
          </Button>
        )}
        <Button data-testid="approval-reject" onPress={() => setOpen("reject")} {...gate(decide)}>
          <Trans id="approval.reject.button">Reject</Trans>
        </Button>
        {view.undo_until === null ? null : (
          <Button data-testid="approval-undo" onPress={() => setOpen("undo")} {...gate(true)}>
            <Trans id="approval.undo.button">Undo my approval</Trans>
          </Button>
        )}
        {view.can_withdraw ? (
          <Button data-testid="approval-withdraw" onPress={() => setOpen("withdraw")} {...gate(true)}>
            <Trans id="approval.withdraw.button">Withdraw request</Trans>
          </Button>
        ) : null}
        {view.can_override ? (
          <Button data-testid="approval-override" onPress={() => setOpen("override")} {...gate(true)}>
            <Trans id="approval.override.button">Publish without approval</Trans>
          </Button>
        ) : null}
      </div>
      {act.failed ? <Failure error={act.failed} /> : null}
      {open === null ? null : (
        <ActionDialog
          spec={specs[open]}
          busy={act.busy === open}
          onRun={(note) => act.run(open, note)}
          onClose={() => setOpen(null)}
        />
      )}
    </div>
  );
}
