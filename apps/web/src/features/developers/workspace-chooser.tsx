import { Trans, useLingui } from "@lingui/react/macro";
import type { ReactNode } from "react";
import { Checkbox, CheckboxGroup, Label } from "react-aria-components";
import { roleLabel } from "../../settings/roles";
import type { Workspace } from "../../shell/shell-data";
import { Box } from "../../ui/box";
import { DirText } from "../../ui/dir-text";

/**
 * Which workspaces something is given access to. One workspace is named rather than offered, and the caller chooses it
 * beforehand.
 */
export function WorkspaceChooser({
  testId,
  none,
  workspaces,
  value,
  onChange,
  note,
}: {
  testId: "consent" | "device";
  /** What is said under a workspace, when there is something to say about it. */
  note?: (workspace: Workspace) => ReactNode;
  /** What the person is told when they have no workspace to give. */
  none: ReactNode;
  workspaces: readonly Workspace[];
  value: string[];
  onChange: (next: string[]) => void;
}) {
  const { i18n } = useLingui();
  if (workspaces.length === 0) return <p data-testid={`${testId}-no-workspace`}>{none}</p>;
  if (workspaces.length === 1) {
    const [only] = workspaces;
    const label = only?.name ?? "";
    return (
      <p data-testid={`${testId}-one-workspace`}>
        <Trans id="oauth.consent.one_workspace">
          Workspace: <DirText>{label}</DirText>
        </Trans>
        {only && note?.(only)}
      </p>
    );
  }
  return (
    <CheckboxGroup value={value} onChange={onChange} className="flex flex-col gap-1">
      <Label className="text-md font-medium">
        <Trans id="oauth.consent.workspaces">Workspaces it may use</Trans>
      </Label>
      {workspaces.map((workspace) => (
        <Checkbox
          key={workspace.id}
          value={workspace.id}
          data-testid={`${testId}-workspace-${workspace.id}`}
          className="group flex min-h-6 pointer-coarse:min-h-11 items-center gap-3 outline-none"
        >
          <Box />
          <span className="min-w-0 break-words">
            <bdi>{workspace.name}</bdi>
            <span className="block text-sm text-text-muted">
              <bdi>{roleLabel(i18n, workspace.role, workspace.role_name)}</bdi>
            </span>
            {note?.(workspace)}
          </span>
        </Checkbox>
      ))}
    </CheckboxGroup>
  );
}
