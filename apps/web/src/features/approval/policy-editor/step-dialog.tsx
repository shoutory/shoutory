import { Trans, useLingui } from "@lingui/react/macro";
import { APPROVAL_LIMITS } from "@shoutory/core/approval/policy";
import { useState } from "react";
import { Checkbox } from "react-aria-components";
import type { Loaded } from "../../../account/use-load";
import type { Member } from "../../../settings/members";
import { ROLES, type RoleRow, roleLabel, roleOptions } from "../../../settings/roles";
import { Box } from "../../../ui/box";
import { Button } from "../../../ui/button";
import { Choice, Choices } from "../../../ui/choices";
import { Dialog } from "../../../ui/dialog";
import { DirText } from "../../../ui/dir-text";
import { ErrorPanel } from "../../../ui/error-panel";
import { LoadingStatus } from "../../../ui/loading-status";
import { Select } from "../../../ui/select";
import { TextField } from "../../../ui/text-field";
import {
  type Contact,
  canDecide,
  contactLabel,
  type DraftStep,
  inactiveContacts,
  isActiveContact,
  mayDecide,
  newStep,
  type StepProblem,
  stepProblem,
} from "./policy-data";

export interface MemberRead {
  state: Loaded<Member[]>;
  reload: () => void;
}
export interface RoleRead {
  state: Loaded<RoleRow[]>;
  reload: () => void;
}
/** The client contacts of the workspace; null where the install has no clients, so no client step is offered. */
export type ContactRead = { state: Loaded<Contact[]>; reload: () => void } | null;

/** A contact's name for a sentence; one who can no longer decide says so, and one who is gone is not named. */
export function useContactName(contacts: ContactRead) {
  const { t } = useLingui();
  const known = new Map(
    (contacts?.state.status === "done" ? contacts.state.data : []).map((contact) => [contact.id, contact]),
  );
  return (id: string): string => {
    const contact = known.get(id);
    if (contact === undefined) return t({ id: "approval.contact_gone", message: "a former contact" });
    const name = contactLabel(contact);
    if (isActiveContact(contact)) return name;
    return t({ id: "approval.contact_inactive", message: `${name} (can no longer approve)` });
  };
}

function ContactBoxes({
  contacts,
  chosen,
  onChange,
}: {
  contacts: NonNullable<ContactRead>;
  chosen: string[];
  onChange: (ids: string[]) => void;
}) {
  const nameOf = useContactName(contacts);
  if (contacts.state.status === "loading") {
    return (
      <LoadingStatus
        shape="rows"
        label={<Trans id="approval.contacts_loading">Loading contacts</Trans>}
        retry={contacts.reload}
      />
    );
  }
  if (contacts.state.status === "failed") {
    return (
      <ErrorPanel
        error={contacts.state.error}
        what={<Trans id="approval.contacts_failed">We could not load the contacts</Trans>}
        meaning={<Trans id="approval.contacts_failed.meaning">Nothing was changed. Try again.</Trans>}
        onRetry={contacts.reload}
      />
    );
  }
  const offered = contacts.state.data.filter((one) => isActiveContact(one) || chosen.includes(one.id));
  if (offered.length === 0) {
    return (
      <p data-testid="approval-contacts-empty" className="text-sm text-text-muted">
        <Trans id="approval.contacts_empty">
          There are no client contacts yet. Add one on the share links page, then choose them here.
        </Trans>
      </p>
    );
  }
  return (
    <fieldset className="flex flex-col gap-2">
      <legend className="text-sm font-medium">
        <Trans id="approval.step.contacts">Clients who decide</Trans>
      </legend>
      {offered.map((contact) => (
        <Checkbox
          key={contact.id}
          data-testid="approval-contact"
          data-contact={contact.id}
          isSelected={chosen.includes(contact.id)}
          onChange={(on) => onChange(on ? [...chosen, contact.id] : chosen.filter((id) => id !== contact.id))}
          className="group flex min-h-6 pointer-coarse:min-h-11 items-center gap-3 outline-none"
        >
          <Box />
          <DirText>{nameOf(contact.id)}</DirText>
        </Checkbox>
      ))}
    </fieldset>
  );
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
    no_contacts: t({ id: "approval.problem.no_contacts", message: "Choose at least one client." }),
    contact_inactive: t({
      id: "approval.problem.contact_inactive",
      message: "A client you chose can no longer approve. Remove them or choose another client.",
    }),
    too_many: t({
      id: "approval.problem.too_many",
      message: `A step can name up to ${maxApprovers} members.`,
    }),
    min_above: t({
      id: "approval.problem.min_above",
      message: "The approvals needed cannot be more than the people you chose.",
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
        shape="rows"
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
            className="group flex min-h-6 pointer-coarse:min-h-11 items-center gap-3 outline-none"
          >
            <Box />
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
      <LoadingStatus
        shape="rows"
        label={<Trans id="approval.roles_loading">Loading roles</Trans>}
        retry={roles.reload}
      />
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

const problemOf = (step: DraftStep, contacts: ContactRead) =>
  stepProblem(step, inactiveContacts(step, contacts?.state.status === "done" ? contacts.state.data : null));

const kindOf = (value: string, sharesWithClients: boolean): DraftStep["kind"] =>
  value === "role" ? "role" : value === "portal" && sharesWithClients ? "portal" : "members";

/** One step: who decides and how many of them. Nothing changes in the policy until Save is pressed there. */
export function StepDialog({
  step,
  members,
  roles,
  contacts,
  onSave,
  onClose,
}: {
  step: DraftStep | null;
  members: MemberRead;
  roles: RoleRead;
  contacts: ContactRead;
  onSave: (step: DraftStep) => void;
  onClose: () => void;
}) {
  const { t } = useLingui();
  const words = useProblemWords();
  const [kind, setKind] = useState<DraftStep["kind"]>(step?.kind ?? "members");
  const [role, setRole] = useState<string>(step?.role_key ?? "approver");
  const [chosen, setChosen] = useState<string[]>(step?.approver_ids ?? []);
  const [chosenContacts, setChosenContacts] = useState<string[]>(step?.contact_ids ?? []);
  const [minText, setMinText] = useState(String(step?.min_approvals ?? 1));
  const base = step ?? newStep();
  const next: DraftStep = {
    ...base,
    kind,
    role_key: role,
    approver_ids: chosen,
    contact_ids: chosenContacts,
    min_approvals: Number(minText),
  };
  const problem = problemOf(next, contacts);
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
        <WhoDecides
          kind={kind}
          onKind={(value) => setKind(kindOf(value, contacts !== null))}
          members={members}
          roles={roles}
          contacts={contacts}
          picked={{ role, members: chosen, contacts: chosenContacts }}
          onPick={{ role: setRole, members: setChosen, contacts: setChosenContacts }}
          problem={problem}
        />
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

/** The choice of who decides and the list that choice shows. */
function WhoDecides({
  kind,
  onKind,
  members,
  roles,
  contacts,
  picked,
  onPick,
  problem,
}: {
  kind: DraftStep["kind"];
  onKind: (value: string) => void;
  members: MemberRead;
  roles: RoleRead;
  contacts: ContactRead;
  picked: { role: string; members: string[]; contacts: string[] };
  onPick: {
    role: (role: string) => void;
    members: (ids: string[]) => void;
    contacts: (ids: string[]) => void;
  };
  problem: StepProblem | null;
}) {
  const { t } = useLingui();
  const words = useProblemWords();
  const listProblem =
    problem === "no_approvers" ||
    problem === "no_contacts" ||
    problem === "contact_inactive" ||
    problem === "too_many";
  return (
    <>
      <Choices label={t({ id: "approval.step.kind", message: "Who decides" })} value={kind} onChange={onKind}>
        <Choice value="members" testId="approval-kind-members">
          <Trans id="approval.kind.members">Chosen members</Trans>
        </Choice>
        <Choice value="role" testId="approval-kind-role">
          <Trans id="approval.kind.role">Anyone with a role</Trans>
        </Choice>
        {contacts === null ? null : (
          <Choice value="portal" testId="approval-kind-portal">
            <Trans id="approval.kind.portal">A client</Trans>
          </Choice>
        )}
      </Choices>
      {kind === "role" ? (
        <RolePick roles={roles} value={picked.role} onChange={onPick.role} />
      ) : kind === "portal" && contacts !== null ? (
        <ContactBoxes contacts={contacts} chosen={picked.contacts} onChange={onPick.contacts} />
      ) : kind === "portal" ? (
        <p data-testid="approval-contacts-unavailable" className="text-sm text-text-muted">
          <Trans id="approval.contacts_unavailable">
            This step asks clients. Only someone who manages clients can change who they are, so it stays as
            it is.
          </Trans>
        </p>
      ) : (
        <MemberBoxes members={members} chosen={picked.members} onChange={onPick.members} />
      )}
      {kind !== "role" && listProblem && problem !== null ? (
        <p role="alert" className="text-sm text-danger" data-testid="approval-step-problem">
          {words[problem]}
        </p>
      ) : null}
    </>
  );
}
