import { Trans, useLingui } from "@lingui/react/macro";
import { useState } from "react";
import { useNavigate } from "react-router";
import { Avatar, workspacePicture } from "../ui/avatar";
import { Button } from "../ui/button";
import { DirText } from "../ui/dir-text";
import { Icon } from "../ui/icon";
import type { Entry } from "./choice-list";
import { useOrganizationPages } from "./organization-pages";
import { Palette } from "./palette";
import { type Organization, useShellWorkspace, type Workspace } from "./shell-data";

// The workspaces under their organizations, in the order the server listed them, then the pages of the organization one
// is in. A person who only holds a seat in a workspace does not see its organization's name, so those stand without one.
function useEntries(organizations: Organization[], workspaces: Workspace[]): Entry[] {
  const { t } = useLingui();
  const pages = useOrganizationPages().map((page) => ({
    id: page.to,
    name: page.label,
    testId: `switch-${page.key}`,
  }));
  const ids = [...new Set(workspaces.map((workspace) => workspace.organization_id))];
  if (ids.length < 2 && pages.length === 0) return workspaces;
  const groups = ids.map((id) => ({
    id: `organization-${id}`,
    name: organizations.find((organization) => organization.id === id)?.name,
    items: workspaces.filter((workspace) => workspace.organization_id === id),
  }));
  const organization = t({ id: "shell.group.organization", message: "Organization" });
  return pages.length === 0 ? groups : [...groups, { id: "pages", name: organization, items: pages }];
}

// The open workspace, with its picture and an arrow that says there are others.
function Opener({ current, onPress }: { current: Workspace | undefined; onPress: () => void }) {
  return (
    <Button
      data-testid="switcher-workspace"
      className="min-w-0 max-w-full max-md:min-w-32 max-md:flex-1 max-md:px-2"
      onPress={onPress}
    >
      <span className="sr-only">
        <Trans id="shell.switcher.workspace">Workspace</Trans>{" "}
      </span>
      {current ? <Avatar name={current.name} src={workspacePicture(current)} size={24} /> : null}
      <span className="min-w-0 truncate">
        {current ? (
          <DirText>{current.name}</DirText>
        ) : (
          <Trans id="shell.palette.title">Switch workspace</Trans>
        )}
      </span>
      <Icon name="switch" />
    </Button>
  );
}

/**
 * The one place a workspace is switched and the organization's pages are found: a button in the top bar that opens the
 * searchable list, which Ctrl/Cmd+K opens too.
 */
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
  const entries = useEntries(organizations, workspaces);
  const current = workspaces.find((workspace) => workspace.id === ws);
  const pages = useOrganizationPages().length;
  const somewhere = pages > 0 || workspaces.some((workspace) => workspace.id !== ws);
  const go = (id: string) => void navigate(id.startsWith("/") ? id : `/w/${id}`);
  return (
    <>
      {somewhere ? <Opener current={current} onPress={() => setOpen(true)} /> : null}
      <Palette entries={entries} isOpen={open} onOpenChange={setOpen} onChoose={go} />
    </>
  );
}
