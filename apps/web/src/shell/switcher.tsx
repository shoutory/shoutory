import { Trans, useLingui } from "@lingui/react/macro";
import { useState } from "react";
import { Button, ComboBox, Input, Label } from "react-aria-components";
import { useNavigate } from "react-router";
import { Button as ShownButton } from "../ui/button";
import { DirText } from "../ui/dir-text";
import { PHONE, useMediaQuery } from "../ui/use-media-query";
import { ChoiceList, type Entry } from "./choice-list";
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

/**
 * The one place a workspace is switched and the organization's pages are found: a field in the top bar, and the same
 * list in a dialog behind Ctrl/Cmd+K, which on a phone a button opens.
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
  const phone = useMediaQuery(PHONE);
  const pages = useOrganizationPages().length;
  const somewhere = pages > 0 || workspaces.some((workspace) => workspace.id !== ws);
  const go = (id: string) => void navigate(id.startsWith("/") ? id : `/w/${id}`);
  const palette = <Palette entries={entries} isOpen={open} onOpenChange={setOpen} onChoose={go} />;
  if (!somewhere) return palette;
  if (phone) {
    return (
      <>
        <ShownButton
          data-testid="switcher-workspace"
          className="min-w-32 flex-1 max-md:px-2"
          onPress={() => setOpen(true)}
        >
          <span className="sr-only">
            <Trans id="shell.switcher.workspace">Workspace</Trans>{" "}
          </span>
          <span className="min-w-0 truncate">
            {current ? (
              <DirText>{current.name}</DirText>
            ) : (
              <Trans id="shell.palette.title">Switch workspace</Trans>
            )}
          </span>
        </ShownButton>
        {palette}
      </>
    );
  }
  return (
    <>
      <ComboBox<Entry>
        defaultItems={entries}
        selectedKey={current?.id ?? null}
        onSelectionChange={(key) => key !== null && key !== current?.id && go(String(key))}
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
      {palette}
    </>
  );
}
