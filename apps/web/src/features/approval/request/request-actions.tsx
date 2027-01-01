import { Trans, useLingui } from "@lingui/react/macro";
import {
  type DecideAnswer,
  decideAnswer,
  decideInput,
  type RequestAnswer,
  undoAnswer,
} from "@shoutory/core/approval/view-model";
import { type ReactNode, useId, useState } from "react";
import { z } from "zod";
import { readZone } from "../../../account/prefs";
import { useStepUp } from "../../../auth/step-up";
import { ApiError, request } from "../../../http/client";
import { formatNumber } from "../../../i18n/i18n";
import { useNeedsServer } from "../../../shell/offline-banner";
import { Button } from "../../../ui/button";
import { Dialog } from "../../../ui/dialog";
import { nameList } from "../../../ui/dir-text";
import { ErrorPanel } from "../../../ui/error-panel";
import { LocalizedDateTime, useFormatPrefs } from "../../../ui/localized";
import { TextArea } from "../../../ui/text-area";
import { useReasonWord } from "../approval-words";
import { HeldNote } from "./held-note";

// What a person does to one request. Every action waits for the server's answer before the screen changes; a decision
// that lost a race (someone decided first, the request closed) is told as such and the screen reads the request again.
const anyAnswer = z.unknown();
const budgetAnswer = z.object({ outcome: z.enum(["approved", "rejected"]) });
type Act = "approve" | "request_changes" | "reject" | "undo" | "withdraw";

interface Props {
  ws: string;
  view: RequestAnswer;
  /** `changed`: the request moved, so the screen reads it again; `said` is what to tell the person. */
  onDone: (said: ReactNode, changed: boolean) => void;
}

type Done = DecideAnswer["outcome"] | "undo" | "undo_withdrawn" | "withdraw";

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
  if (act === "undo") {
    const { state } = await request(undoAnswer, `${base}/undo`, { method: "POST" });
    return state === "withdrawn" ? "undo_withdrawn" : "undo";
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
      // A request over an agent's limit stores no note, so none is promised.
      rejected:
        view.kind === "budget"
          ? t({ id: "approval.done.rejected_budget", message: "Rejected." })
          : t({ id: "approval.done.rejected", message: "Rejected. The author can read your note." }),
      changes_requested: t({
        id: "approval.done.changes",
        message: "Changes requested. The author can read your note.",
      }),
      stale_version: t({
        id: "approval.done.stale",
        message: "This post changed after it was submitted, so nothing was recorded. Review the new version.",
      }),
      undo: t({
        id: "approval.done.undo",
        message: "Your approval is taken back. Every approver decides again from step 1.",
      }),
      undo_withdrawn: t({
        id: "approval.done.undo_withdrawn",
        message:
          "Your approval is taken back. The post is a draft again and will not go out, and no new review starts.",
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
  const lost = error.status === 409;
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
    />
  );
}

type DialogSpec = {
  act: "request_changes" | "reject" | "undo" | "withdraw";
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
      confirm: <Trans id="approval.reject.confirm">Reject</Trans>,
      ...(view.kind === "budget"
        ? {
            impact: (
              <Trans id="approval.reject.impact_budget">
                The request closes as rejected. The channels it names are not published.
              </Trans>
            ),
          }
        : {
            impact: (
              <Trans id="approval.reject.impact">
                The request closes as rejected and the author can read your note. The post does not publish.
              </Trans>
            ),
            field: t({ id: "approval.reject.note", message: "Why you are rejecting it" }),
          }),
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
      impact:
        view.kind === "edit" || view.kind === "delete" ? (
          <Trans id="approval.withdraw.impact_change">
            The request closes and the published post stays as it is. Nothing is deleted.
          </Trans>
        ) : (
          <Trans id="approval.withdraw.impact">
            The request closes and the post goes back to draft, unpublished. It needs a new request before it
            can go out. Nothing is deleted.
          </Trans>
        ),
      confirm: <Trans id="approval.withdraw.confirm">Withdraw</Trans>,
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
        <Button data-testid="approval-dialog-cancel" onPress={onClose} aria-disabled={busy}>
          <Trans id="approval.dialog.cancel">Cancel</Trans>
        </Button>
        <Button
          data-testid="approval-dialog-confirm"
          rank={spec.act === "reject" ? "danger" : "primary"}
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

/** Whether the reader's approval is the last one the request waits for. */
function completes({ can_decide, current_step, steps }: RequestAnswer): boolean {
  const last = steps.at(-1);
  return can_decide && last?.step_no === current_step && last.approvals + 1 >= last.min_approvals;
}

// What approving does to a time that has already passed: inside the workspace's window the post goes out at once,
// past it the post is not sent by itself. A held target is promised neither.
function LateNote({ view }: { view: RequestAnswer }) {
  const [readAt] = useState(() => Date.now());
  if (view.state !== "open" || (view.kind !== "publish" && view.kind !== "budget")) return null;
  const late = view.variants.flatMap((one) => {
    const by = one.held != null || one.schedule === null ? -1 : readAt - Date.parse(one.schedule.due_at);
    return by > 0 ? [{ by, name: one.channel.display_name }] : [];
  });
  if (late.length === 0) return null;
  const missed = late.some(({ by }) => by > view.lateness_tolerance_minutes * 60_000);
  // Beside the note on a held channel, this one says which channels it is about.
  const someHeld = view.variants.some((one) => one.held != null);
  return (
    <p data-testid="approval-late" data-state={missed ? "missed" : "now"}>
      {someHeld ? `${nameList(late.map((one) => one.name))}: ` : null}
      {missed ? (
        <Trans id="approval.late.missed">
          A time here is too far past, so approving will not send it. Choose a new time on the post.
        </Trans>
      ) : completes(view) ? (
        <Trans id="approval.late.now">The time has passed, so approving sends the post at once.</Trans>
      ) : (
        <Trans id="approval.late.later">
          The time has passed. The post is sent at once when it is fully approved.
        </Trans>
      )}
    </p>
  );
}

// Why the buttons are off. The reason the decisions share is said once, under the row, and they point to it; a button
// with another reason says its own.
function useGate(view: RequestAnswer) {
  const reasonWord = useReasonWord();
  const needs = useNeedsServer();
  const id = useId();
  const offline = "reason" in needs ? needs.reason : undefined;
  const why = view.decide_reason === null ? undefined : reasonWord(view.decide_reason);
  const shared = view.can_decide ? offline : (why ?? offline);
  const gate = (allowed: boolean) => {
    if (allowed && offline === undefined) return {};
    const reason = allowed ? offline : (why ?? offline);
    const said =
      reason !== undefined && reason === shared ? { "aria-describedby": id } : reason ? { reason } : {};
    return { "aria-disabled": true as const, ...said };
  };
  return { gate, id, shared };
}

export function ActionBar(props: Props) {
  const { view } = props;
  const act = useAct(props);
  const specs = useSpecs(view);
  const [open, setOpen] = useState<DialogSpec["act"] | null>(null);
  const decide = view.can_decide;
  const { gate, id, shared } = useGate(view);
  return (
    <div className="flex flex-col gap-3" data-testid="approval-actions">
      <HeldNote ws={props.ws} view={view} />
      <LateNote view={view} />
      <div className="flex flex-wrap items-start gap-3">
        <Button
          data-testid="approval-approve"
          rank="primary"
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
        <Button
          rank="danger"
          data-testid="approval-reject"
          onPress={() => setOpen("reject")}
          {...gate(decide)}
        >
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
      </div>
      {shared === undefined ? null : (
        <p id={id} className="text-sm text-text-muted">
          {shared}
        </p>
      )}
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
