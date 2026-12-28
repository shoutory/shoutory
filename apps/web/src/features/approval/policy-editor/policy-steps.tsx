import { Trans, useLingui } from "@lingui/react/macro";
import { APPROVAL_LIMITS, type PlannedStep } from "@shoutory/core/approval/policy";
import { useState } from "react";
import { GridList, GridListItem, useDragAndDrop } from "react-aria-components";
import { formatNumber } from "../../../i18n/i18n";
import type { Member } from "../../../settings/members";
import type { RoleRow } from "../../../settings/roles";
import { Button } from "../../../ui/button";
import { listOf } from "../../../ui/dir-text";
import { DragGrip } from "../../../ui/drag-grip";
import { useFormatPrefs } from "../../../ui/localized";
import { type Draft, type DraftStep, moveStep, planOf } from "./policy-data";
import {
  type ContactRead,
  type MemberRead,
  type RoleRead,
  StepDialog,
  useContactName,
  useMemberName,
  useRoleName,
} from "./step-dialog";

/** One step in a sentence, the same words in a row of the list and in the preview. */
function useSentence(members: readonly Member[], roles: readonly RoleRow[], contacts: ContactRead) {
  const { t } = useLingui();
  const prefs = useFormatPrefs();
  const nameOf = useMemberName(members);
  const roleName = useRoleName(roles);
  const contactName = useContactName(contacts);
  return (step: PlannedStep): string => {
    const count = formatNumber(step.minApprovals, prefs);
    if (step.contactIds !== null) {
      const who = listOf(step.contactIds.map(contactName));
      return t({ id: "approval.sentence.members", message: `At least ${count} of ${who}` });
    }
    if (step.roleKey !== null) {
      const role = roleName(step.roleKey);
      return t({
        id: "approval.sentence.role",
        message: `At least ${count} from anyone with the ${role} role`,
      });
    }
    const who = listOf((step.approverIds ?? []).map(nameOf));
    return t({ id: "approval.sentence.members", message: `At least ${count} of ${who}` });
  };
}

/** What a post would go through, in order: shown beside the editor so a change is seen before it is saved. */
export function Preview({
  draft,
  members,
  roles,
  contacts,
}: {
  draft: Draft;
  members: readonly Member[];
  roles: readonly RoleRow[];
  contacts: ContactRead;
}) {
  const { t } = useLingui();
  const sentence = useSentence(members, roles, contacts);
  const prefs = useFormatPrefs();
  return (
    <section
      data-testid="approval-preview"
      className="flex flex-col gap-2 rounded-md border border-border p-4"
    >
      <h2 className="text-md font-medium">
        <Trans id="approval.preview.title">This post would need:</Trans>
      </h2>
      <ol className="flex flex-col gap-1">
        {planOf(draft.steps).map((step) => {
          const n = formatNumber(step.stepNo, prefs);
          const text = sentence(step);
          return (
            <li key={step.stepNo} data-testid="approval-preview-step">
              {t({ id: "approval.preview.step", message: `Step ${n}: ${text}` })}
            </li>
          );
        })}
      </ol>
    </section>
  );
}

interface RowProps {
  step: DraftStep;
  at: number;
  count: number;
  sentence: string;
  unheld: boolean;
  onMove: (to: number) => void;
  onEdit: () => void;
  onRemove: () => void;
}

// Only the whole list of members can say that nobody has a role; until it is read, nothing is claimed.
function nobodyHolds(step: DraftStep, members: MemberRead): boolean {
  if (step.kind !== "role" || members.state.status !== "done") return false;
  return !members.state.data.some((one) => one.status === "active" && one.role === step.role_key);
}

function StepRow({ step, at, count, sentence, unheld, onMove, onEdit, onRemove }: RowProps) {
  const { t } = useLingui();
  const prefs = useFormatPrefs();
  const n = formatNumber(at + 1, prefs);
  const edge = (blocked: boolean, reason: string) =>
    blocked ? { "aria-disabled": true as const, reason } : {};
  return (
    <GridListItem
      id={step.key}
      textValue={`${n}. ${sentence}`}
      data-testid="approval-step"
      data-kind={step.kind}
      className="rounded-md border border-border p-3 outline-offset-2 focus-visible:outline-2 focus-visible:outline-focus"
    >
      <div className="flex flex-wrap items-center gap-3">
        <DragGrip
          label={t({ id: "approval.step.drag", message: `Drag step ${n}` })}
          testId="approval-step-drag"
        />
        <p className="min-w-48 flex-1">
          <strong>
            <Trans id="approval.step.label">Step {n}</Trans>
          </strong>
          {": "}
          {sentence}
          {unheld ? (
            <span data-testid="approval-step-unheld" className="block text-sm font-medium">
              <Trans id="approval.step.unheld">
                Nobody has this role now, so nobody can approve this step.
              </Trans>
            </span>
          ) : null}
        </p>
        <Button
          data-testid="approval-step-up"
          aria-label={t({ id: "approval.step.up", message: `Move up, step ${n}` })}
          onPress={() => onMove(at - 1)}
          {...edge(at === 0, t({ id: "approval.step.first", message: "This is the first step." }))}
        >
          <Trans id="approval.step.up_label">Move up</Trans>
        </Button>
        <Button
          data-testid="approval-step-down"
          aria-label={t({ id: "approval.step.down", message: `Move down, step ${n}` })}
          onPress={() => onMove(at + 1)}
          {...edge(at === count - 1, t({ id: "approval.step.last", message: "This is the last step." }))}
        >
          <Trans id="approval.step.down_label">Move down</Trans>
        </Button>
        <Button
          data-testid="approval-step-edit"
          aria-label={t({ id: "approval.step.edit", message: `Edit step ${n}` })}
          onPress={onEdit}
        >
          <Trans id="approval.step.edit_label">Edit</Trans>
        </Button>
        <Button
          data-testid="approval-step-remove"
          aria-label={t({ id: "approval.step.remove", message: `Remove step ${n}` })}
          onPress={onRemove}
          {...edge(
            count === 1,
            t({ id: "approval.step.only", message: "A policy needs at least one step." }),
          )}
        >
          <Trans id="approval.step.remove_label">Remove</Trans>
        </Button>
      </div>
    </GridListItem>
  );
}

// A drop lands before or after the row it is over; the same move as the buttons make.
function useReorder(steps: DraftStep[], move: (from: number, to: number) => void) {
  return useDragAndDrop({
    getItems: (keys) => [...keys].map((key) => ({ "text/plain": String(key) })),
    onReorder: (event) => {
      const from = steps.findIndex((step) => step.key === [...event.keys][0]);
      const over = steps.findIndex((step) => step.key === event.target.key);
      if (from < 0 || over < 0) return;
      const to = event.target.dropPosition === "after" ? over + 1 : over;
      move(from, from < to ? to - 1 : to);
    },
  }).dragAndDropHooks;
}

// A move of one step, with the words that say where it went.
function useAnnouncedMove(steps: DraftStep[], onChange: (steps: DraftStep[]) => void) {
  const { t } = useLingui();
  const prefs = useFormatPrefs();
  const [announced, setAnnounced] = useState("");
  const move = (from: number, to: number) => {
    if (to < 0 || to >= steps.length || from === to) return;
    onChange(moveStep(steps, from, to));
    const [a, b, c] = [from + 1, to + 1, steps.length].map((value) => formatNumber(value, prefs));
    setAnnounced(t({ id: "approval.step.moved", message: `Step ${a} moved to position ${b} of ${c}` }));
  };
  return { announced, move };
}

/** The ordered steps. A step moves by drag or by the Move buttons, and the move is announced either way. */
export function StepList({
  steps,
  members,
  roles,
  contacts,
  onChange,
}: {
  steps: DraftStep[];
  members: MemberRead;
  roles: RoleRead;
  contacts: ContactRead;
  onChange: (steps: DraftStep[]) => void;
}) {
  const { t } = useLingui();
  const sentence = useSentence(
    members.state.status === "done" ? members.state.data : [],
    roles.state.status === "done" ? roles.state.data : [],
    contacts,
  );
  const [editing, setEditing] = useState<DraftStep | "new" | null>(null);
  const plan = planOf(steps);
  const { announced, move } = useAnnouncedMove(steps, onChange);
  const hooks = useReorder(steps, move);
  return (
    <div className="flex flex-col gap-3">
      <GridList
        aria-label={t({ id: "approval.steps.label", message: "Approval steps, in order" })}
        items={steps}
        dragAndDropHooks={hooks}
        dependencies={[steps, sentence, members.state]}
        className="flex flex-col gap-2"
      >
        {(step) => {
          const at = steps.indexOf(step);
          return (
            <StepRow
              step={step}
              at={at}
              count={steps.length}
              sentence={plan[at] ? sentence(plan[at]) : ""}
              unheld={nobodyHolds(step, members)}
              onMove={(to) => move(at, to)}
              onEdit={() => setEditing(step)}
              onRemove={() => onChange(steps.filter((one) => one !== step))}
            />
          );
        }}
      </GridList>
      <p role="status" data-testid="approval-reorder-live" className="sr-only">
        {announced}
      </p>
      <AddStep steps={steps} onAdd={() => setEditing("new")} />
      {editing === null ? null : (
        <StepDialog
          step={editing === "new" ? null : editing}
          members={members}
          roles={roles}
          contacts={contacts}
          onClose={() => setEditing(null)}
          onSave={(saved) => {
            onChange(
              editing === "new" ? [...steps, saved] : steps.map((one) => (one === editing ? saved : one)),
            );
            setEditing(null);
          }}
        />
      )}
    </div>
  );
}

function AddStep({ steps, onAdd }: { steps: DraftStep[]; onAdd: () => void }) {
  const { t } = useLingui();
  const maxSteps = APPROVAL_LIMITS.steps;
  const full = steps.length >= maxSteps;
  return (
    <div>
      <Button
        data-testid="approval-step-add"
        onPress={onAdd}
        {...(full
          ? {
              "aria-disabled": true as const,
              reason: t({ id: "approval.step.cap", message: `A policy holds up to ${maxSteps} steps.` }),
            }
          : {})}
      >
        <Trans id="approval.step.add">Add a step</Trans>
      </Button>
    </div>
  );
}
