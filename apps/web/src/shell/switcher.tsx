import { Trans } from "@lingui/react/macro";
import { useState } from "react";
import { Button, ComboBox, Input, Label } from "react-aria-components";
import { useNavigate } from "react-router";
import { ChoiceList } from "./choice-list";
import { Palette } from "./palette";
import { type Organization, useShellWorkspace, type Workspace } from "./shell-data";

export interface ChoiceGroup {
  id: string;
  name: string | undefined;
  items: Workspace[];
}

// The workspaces under their organizations, in the order the server listed them. A person who only holds a seat in a
// workspace does not see its organization's name, so those stand without a heading.
function grouped(organizations: Organization[], workspaces: Workspace[]): ChoiceGroup[] {
  const ids = [...new Set(workspaces.map((workspace) => workspace.organization_id))];
  return ids.map((id) => ({
    id: `organization-${id}`,
    name: organizations.find((organization) => organization.id === id)?.name,
    items: workspaces.filter((workspace) => workspace.organization_id === id),
  }));
}

/** The one place a workspace is switched: a field in the top bar, and the palette behind Ctrl/Cmd+K. */
export function Switchers({
  organizations,
  workspaces,
}: {
  organizations: Organization[];
  workspaces: Workspace[];
}) {
  const navigate = useNavigate();
  const ws = useShellWorkspace();
  const [open, setOpen] = useState(false);
  const groups = grouped(organizations, workspaces);
  const known = workspaces.some((workspace) => workspace.id === ws);
  return (
    <>
      {workspaces.some((workspace) => workspace.id !== ws) ? (
        <ComboBox<ChoiceGroup | Workspace>
          defaultItems={groups.length > 1 ? groups : workspaces}
          selectedKey={known ? (ws ?? null) : null}
          onSelectionChange={(key) => key !== null && void navigate(`/w/${String(key)}`)}
          className="flex w-full flex-wrap items-center gap-2 md:w-auto lg:flex-nowrap"
        >
          <Label className="text-sm lg:whitespace-nowrap">
            <Trans id="shell.switcher.workspace">Workspace</Trans>
          </Label>
          <div className="flex min-w-0 flex-1 items-center gap-1">
            <Input
              data-testid="switcher-workspace"
              className="min-h-10 w-full min-w-20 pointer-coarse:min-h-11 rounded-md border border-border-control bg-surface px-3 text-md"
            />
            <Button className="min-h-10 min-w-10 pointer-coarse:min-h-11 pointer-coarse:min-w-11 rounded-md border border-border-control">
              <span aria-hidden="true">▾</span>
            </Button>
          </div>
          <ChoiceList />
        </ComboBox>
      ) : null}
      <Palette workspaces={workspaces} isOpen={open} onOpenChange={setOpen} />
    </>
  );
}
