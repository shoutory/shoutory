import { Trans, useLingui } from "@lingui/react/macro";
import { SCOPES, type Scope } from "@shoutory/core/authz/scopes";
import { type ReactNode, useState } from "react";
import { Checkbox, CheckboxGroup, Label } from "react-aria-components";
import { z } from "zod";
import { type ApiError, outcomeUnknown, request } from "../../../http/client";
import { ConfirmChange } from "../../../settings/member-actions";
import { Box } from "../../../ui/box";
import { DirText } from "../../../ui/dir-text";
import { SCOPE_GROUPS, SCOPE_NAMES } from "../api-keys/api-keys-data";
import { type AppGrant, revokeGrantPath } from "./connected-apps-data";

export interface Editing {
  readonly app: string;
  readonly grant: AppGrant;
  /** The viewer connected the app themselves: only then can permissions be added. */
  readonly own: boolean;
}

const savedSchema = z.object({ scopes: z.array(z.string()) });
const OFFLINE = "offline_access";

const REFUSALS: Record<string, { what: ReactNode; meaning: ReactNode }> = {
  version_changed: {
    what: <Trans id="connected_apps.edit.changed.what">These permissions changed meanwhile</Trans>,
    meaning: (
      <Trans id="connected_apps.edit.changed.meaning">
        Nothing was saved. Reload the page and try again.
      </Trans>
    ),
  },
  decide_needs_approver: {
    what: <Trans id="connected_apps.edit.decide.what">This person cannot approve posts here</Trans>,
    meaning: (
      <Trans id="connected_apps.edit.decide.meaning">
        An app cannot do more than the person who connected it. Nothing was saved.
      </Trans>
    ),
  },
  delete_needs_admin: {
    what: <Trans id="connected_apps.edit.delete.what">Only an Owner or Admin can let an app delete</Trans>,
    meaning: (
      <Trans id="connected_apps.edit.delete.meaning">
        The person who connected the app is not an Owner or Admin of this workspace. Nothing was saved.
      </Trans>
    ),
  },
  raise_needs_holder: {
    what: (
      <Trans id="connected_apps.edit.holder.what">
        Only the person who connected the app can add permissions
      </Trans>
    ),
    meaning: <Trans id="connected_apps.edit.holder.meaning">Nothing was saved.</Trans>,
  },
  workspace_archived: {
    what: <Trans id="connected_apps.edit.archived.what">This workspace is archived</Trans>,
    meaning: (
      <Trans id="connected_apps.edit.archived.meaning">
        Permissions can be removed but not added. Nothing was saved.
      </Trans>
    ),
  },
};

const UNKNOWN = {
  what: <Trans id="connected_apps.edit.unknown.what">We do not know whether the change was saved</Trans>,
  meaning: (
    <Trans id="connected_apps.edit.unknown.meaning">
      The answer did not arrive. The list has been read again, so check what the app can do there.
    </Trans>
  ),
};

const refusalCopy = (error: ApiError) =>
  outcomeUnknown(error) ? UNKNOWN : REFUSALS[error.details?.reason ?? ""];

function ScopeChoices({
  value,
  offered,
  onChange,
}: {
  value: Scope[];
  offered: readonly Scope[];
  onChange: (next: Scope[]) => void;
}) {
  const { i18n } = useLingui();
  const groups = SCOPE_GROUPS.map((group) => ({
    ...group,
    scopes: group.scopes.filter((scope) => offered.includes(scope)),
  })).filter((group) => group.scopes.length > 0);
  return (
    <div className="flex max-h-72 flex-col gap-3 overflow-y-auto">
      {groups.map((group) => (
        <CheckboxGroup
          key={group.id}
          value={value.filter((scope) => group.scopes.includes(scope))}
          onChange={(next) =>
            onChange([...value.filter((scope) => !group.scopes.includes(scope)), ...(next as Scope[])])
          }
          className="flex flex-col gap-1"
        >
          <Label className="text-sm text-text-muted">{i18n._(group.title)}</Label>
          {group.scopes.map((scope) => (
            <Checkbox
              key={scope}
              value={scope}
              data-testid={`grant-scope-${scope}`}
              className="group flex min-h-6 pointer-coarse:min-h-11 items-center gap-3 outline-none"
            >
              <Box />
              <span>{i18n._(SCOPE_NAMES[scope])}</span>
            </Checkbox>
          ))}
        </CheckboxGroup>
      ))}
    </div>
  );
}

// What saving would stop, and what the delete permission needs besides.
function Effects({ editing, chosen }: { editing: Editing; chosen: readonly Scope[] }) {
  const { app, grant } = editing;
  const removed = (scope: Scope) => grant.scopes.includes(scope) && !chosen.includes(scope);
  const workspace = grant.workspace_name;
  return (
    <span className="flex flex-col gap-2 text-sm">
      {chosen.includes("posts:delete") ? (
        <span>
          <Trans id="connected_apps.edit.delete_setting">
            Deleting also needs the agent's own delete setting, which an Owner or Admin turns on.
          </Trans>
        </span>
      ) : null}
      {removed("posts:schedule") ? (
        <span className="font-medium">
          <Trans id="connected_apps.edit.no_publish">
            After you save, <DirText>{app}</DirText> can no longer schedule or publish in{" "}
            <DirText>{workspace}</DirText>.
          </Trans>
        </span>
      ) : null}
      {removed("posts:delete") ? (
        <span className="font-medium">
          <Trans id="connected_apps.edit.no_delete">
            After you save, <DirText>{app}</DirText> can no longer delete posts in{" "}
            <DirText>{workspace}</DirText>.
          </Trans>
        </span>
      ) : null}
      {chosen.length === 0 ? (
        <span role="alert">
          <Trans id="connected_apps.edit.keep_one">
            Keep at least one permission, or revoke the access instead.
          </Trans>
        </span>
      ) : null}
    </span>
  );
}

function EditBody({ editing, chosen, onChange }: EditProps) {
  return (
    <div className="flex flex-col gap-4">
      <p>
        <Trans id="connected_apps.edit.intro">
          Choose what <DirText>{editing.app}</DirText> may do in{" "}
          <DirText>{editing.grant.workspace_name}</DirText>. It holds at the app's next call.
        </Trans>
      </p>
      {editing.own ? null : (
        <p className="text-sm">
          <Trans id="connected_apps.edit.only_lower">
            Only the person who connected the app can add permissions. You can take away what it holds.
          </Trans>
        </p>
      )}
      <ScopeChoices
        value={chosen}
        offered={editing.own ? SCOPES : editing.grant.scopes.filter(isScope)}
        onChange={onChange}
      />
      <Effects editing={editing} chosen={chosen} />
    </div>
  );
}

interface EditProps {
  editing: Editing;
  chosen: Scope[];
  onChange: (next: Scope[]) => void;
}

const isScope = (code: string): code is Scope => (SCOPES as readonly string[]).includes(code);

/** The dialog for one grant. It is made anew for each, so it starts from what that grant holds. */
export function EditPermissions({
  editing,
  onClose,
  onSaved,
  onUnknown,
}: {
  editing: Editing;
  onClose: () => void;
  onSaved: () => void;
  /** The answer to a save was lost: what is stored has to be read again. */
  onUnknown: () => void;
}) {
  const { grant, app } = editing;
  const [chosen, setChosen] = useState<Scope[]>(() => grant.scopes.filter(isScope));
  return (
    <ConfirmChange
      title={
        <Trans id="connected_apps.edit.title">
          Permissions of <DirText>{app}</DirText>
        </Trans>
      }
      label={<Trans id="connected_apps.edit.save">Save permissions</Trans>}
      isOpen
      onClose={onClose}
      copyFor={refusalCopy}
      form
      unavailable={chosen.length === 0}
      run={async () => {
        const kept = grant.scopes.includes(OFFLINE) ? [OFFLINE] : [];
        await request(savedSchema, revokeGrantPath(grant.id), {
          method: "PATCH",
          body: { scopes: [...chosen, ...kept], previous_scopes: grant.scopes },
        });
      }}
      onDone={onSaved}
      onFailure={(error) => {
        if (outcomeUnknown(error)) onUnknown();
      }}
    >
      <EditBody editing={editing} chosen={chosen} onChange={setChosen} />
    </ConfirmChange>
  );
}
