import { Trans, useLingui } from "@lingui/react/macro";
import { APPROVAL_LIMITS } from "@shoutory/core/approval/policy";
import { useState } from "react";
import { Checkbox } from "react-aria-components";
import type { Loaded } from "../../../account/use-load";
import type { Member } from "../../../settings/members";
import { ROLES, type RoleRow, roleLabel, roleOptions } from "../../../settings/roles";
import { Button } from "../../../ui/button";
import { Choice, Choices } from "../../../ui/choices";
import { Dialog } from "../../../ui/dialog";
import { DirText } from "../../../ui/dir-text";
import { ErrorPanel } from "../../../ui/error-panel";
import { LoadingStatus } from "../../../ui/loading-status";
import { Select } from "../../../ui/select";
import { TextField } from "../../../ui/text-field";
import { canDecide, type DraftStep, mayDecide, newStep, type StepProblem, stepProblem } from "./policy-data";

export interface MemberRead {
  state: Loaded<Member[]>;
  reload: () => void;
}
export interface RoleRead {
  state: Loaded<RoleRow[]>;
  reload: () => void;
}

/**
 * A role's name for a sentence. A built-in role has its label at once; a custom role has its name once the list is in,
 * and a neutral word until then, or when the list cannot say (a failed read, a role that is gone): its key is never shown.
 */
export function useRoleName(roles: readonly RoleRow[]) {
  const { t, i18n } = useLingui();
  const neutral = t({ id: "approval.role_unknown", message: "custom" });
  return (key: string): string => {
    const found = roles.find((role) => role.key === key);
    if (found !== undefined) return roleLabel(i18n, key, found.name);
    return Object.hasOwn(ROLES, key) ? roleLabel(i18n, key, key) : neutral;
  };
}

/** A member's name; one who was listed and can no longer approve says so, and one who left is not named. */
export function useMemberName(members: readonly Member[]) {
  const { t } = useLingui();
  const known = new Map(members.map((member) => [member.user_id, member]));
  return (id: string): string => {
    const member = known.get(id);
    if (member === undefined) return t({ id: "approval.member_gone", message: "a former member" });
    if (canDecide(member)) return member.name;
    const name = member.name;
    return t({ id: "approval.cannot_approve", message: `${name} (can no longer approve)` });
  };
}

function useProblemWords(): Record<StepProblem, string> {
  const { t } = useLingui();
  const maxApprovers = APPROVAL_LIMITS.approversPerStep;
  return {
    no_approvers: t({ id: "approval.problem.no_approvers", message: "Choose at least one member." }),
    too_many: t({
      id: "approval.problem.too_many",
      message: `A step can name up to ${maxApprovers} members.`,
    }),
    min_above: t({
      id: "approval.problem.min_above",
      message: "The approvals needed cannot be more than the members you chose.",
    }),
    min_low: t({ id: "approval.problem.min_low", message: "Use a whole number of 1 or more." }),
  };
}

function MemberBoxes({
  members,
  chosen,
  onChange,
}: {
  members: MemberRead;
  chosen: string[];
  onChange: (ids: string[]) => void;
}) {
  const nameOf = useMemberName(members.state.status === "done" ? members.state.data : []);
  if (members.state.status === "loading") {
    return (
      <LoadingStatus
        label={<Trans id="approval.members_loading">Loading members</Trans>}
        retry={members.reload}
      />
    );
  }
  if (members.state.status === "failed") {
    return (
      <ErrorPanel
        error={members.state.error}
        what={<Trans id="approval.members_failed">We could not load the members</Trans>}
        meaning={<Trans id="approval.members_failed.meaning">Nothing was changed. Try again.</Trans>}
        onRetry={members.reload}
      />
    );
  }
  return (
    <fieldset className="flex flex-col gap-2">
      <legend className="text-sm font-medium">
        <Trans id="approval.step.members">Members who decide</Trans>
      </legend>
      {members.state.data
        .filter((one) => canDecide(one) || chosen.includes(one.user_id))
        .map((member) => (
          <Checkbox
            key={member.user_id}
            data-testid="approval-approver"
            data-member={member.user_id}
            isSelected={chosen.includes(member.user_id)}
            onChange={(on) =>
              onChange(on ? [...chosen, member.user_id] : chosen.filter((id) => id !== member.user_id))
            }
            className="flex min-h-6 pointer-coarse:min-h-11 items-center gap-3"
          >
            <DirText>{nameOf(member.user_id)}</DirText>
          </Checkbox>
        ))}
    </fieldset>
  );
}

function RolePick({
  roles,
  value,
  onChange,
}: {
  roles: RoleRead;
  value: string;
  onChange: (role: string) => void;
}) {
  const { t, i18n } = useLingui();
  if (roles.state.status === "loading") {
    return (
      <LoadingStatus label={<Trans id="approval.roles_loading">Loading roles</Trans>} retry={roles.reload} />
    );
  }
  if (roles.state.status === "failed") {
    return (
      <ErrorPanel
        error={roles.state.error}
        what={<Trans id="approval.roles_failed">We could not load the roles</Trans>}
        meaning={<Trans id="approval.roles_failed.meaning">Nothing was changed. Try again.</Trans>}
        onRetry={roles.reload}
      />
    );
  }
  // A role chosen earlier that can no longer decide stays listed, so the step still reads as it was saved.
  const offered = roles.state.data.filter((role) => mayDecide(role.permissions) || role.key === value);
  return (
    <Select
      label={t({ id: "approval.step.role", message: "Role that decides" })}
      testId="approval-step-role"
      value={value}
      onChange={onChange}
      options={roleOptions(i18n, offered)}
    />
  );
}

/** One step: who decides and how many of them. Nothing changes in the policy until Save is pressed there. */
export function StepDialog({
  step,
  members,
  roles,
  onSave,
  onClose,
}: {
  step: DraftStep | null;
  members: MemberRead;
  roles: RoleRead;
  onSave: (step: DraftStep) => void;
  onClose: () => void;
}) {
  const { t } = useLingui();
  const words = useProblemWords();
  const [kind, setKind] = useState<DraftStep["kind"]>(step?.kind ?? "members");
  const [role, setRole] = useState<string>(step?.role_key ?? "approver");
  const [chosen, setChosen] = useState<string[]>(step?.approver_ids ?? []);
  const [minText, setMinText] = useState(String(step?.min_approvals ?? 1));
  const base = step ?? newStep();
  const next: DraftStep = {
    ...base,
    kind,
    role_key: role,
    approver_ids: chosen,
    min_approvals: Number(minText),
  };
  const problem = stepProblem(next);
  const minInvalid = problem === "min_low" || problem === "min_above";
  return (
    <Dialog
      isOpen
      onOpenChange={(open) => !open && onClose()}
      title={
        step === null ? (
          <Trans id="approval.step.new_title">Add a step</Trans>
        ) : (
          <Trans id="approval.step.edit_title">Edit this step</Trans>
        )
      }
    >
      <div className="flex flex-col gap-4" data-testid="approval-step-dialog">
        <Choices
          label={t({ id: "approval.step.kind", message: "Who decides" })}
          value={kind}
          onChange={(value) => setKind(value === "role" ? "role" : "members")}
        >
          <Choice value="members" testId="approval-kind-members">
            <Trans id="approval.kind.members">Chosen members</Trans>
          </Choice>
          <Choice value="role" testId="approval-kind-role">
            <Trans id="approval.kind.role">Anyone with a role</Trans>
          </Choice>
        </Choices>
        {kind === "role" ? (
          <RolePick roles={roles} value={role} onChange={setRole} />
        ) : (
          <MemberBoxes members={members} chosen={chosen} onChange={setChosen} />
        )}
        {kind === "members" && (problem === "no_approvers" || problem === "too_many") ? (
          <p role="alert" className="text-sm text-danger" data-testid="approval-step-problem">
            {words[problem]}
          </p>
        ) : null}
        <TextField
          label={t({ id: "approval.step.min", message: "Approvals needed" })}
          testId="approval-step-min"
          placeholder={t({ id: "approval.ph.min", message: "2" })}
          ltr
          inputMode="numeric"
          value={minText}
          onChange={setMinText}
          {...(minInvalid && problem ? { errorMessage: words[problem] } : {})}
        />
        <div className="flex flex-wrap justify-end gap-3">
          <Button onPress={onClose}>
            <Trans id="approval.cancel">Cancel</Trans>
          </Button>
          <Button
            data-testid="approval-step-save"
            onPress={() => onSave(next)}
            {...(problem === null ? {} : { "aria-disabled": true as const })}
          >
            <Trans id="approval.step.keep">Keep this step</Trans>
          </Button>
        </div>
      </div>
    </Dialog>
  );
}
