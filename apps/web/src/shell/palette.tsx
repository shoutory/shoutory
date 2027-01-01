import { Trans } from "@lingui/react/macro";
import { useEffect } from "react";
import {
  Autocomplete,
  Input,
  Label,
  ListBox,
  ListBoxItem,
  SearchField,
  useFilter,
} from "react-aria-components";
import { useNavigate } from "react-router";
import { Dialog } from "../ui/dialog";
import { DirText } from "../ui/dir-text";
import { ArchivedMark } from "./choice-list";
import type { Workspace } from "./shell-data";

/** The workspaces in a dialog, which is a sheet on a phone; Ctrl/Cmd+K opens it anywhere. */
export function Palette({
  workspaces,
  isOpen,
  onOpenChange,
}: {
  workspaces: Workspace[];
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const navigate = useNavigate();
  const { contains } = useFilter({ sensitivity: "base" });

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        onOpenChange(true);
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onOpenChange]);

  return (
    <Dialog
      title={<Trans id="shell.palette.title">Switch workspace</Trans>}
      isOpen={isOpen}
      onOpenChange={onOpenChange}
    >
      {/* The filter text lives in the Autocomplete, which goes with the dialog: a reopened palette starts clean. */}
      <Autocomplete filter={contains}>
        <SearchField autoFocus className="flex flex-col gap-2">
          <Label>
            <Trans id="shell.palette.search">Search workspaces</Trans>
          </Label>
          <Input
            data-testid="palette-search"
            className="min-h-10 pointer-coarse:min-h-11 rounded-md border border-border-control bg-surface px-3 text-md"
          />
        </SearchField>
        <ListBox
          items={workspaces}
          autoFocus="first"
          onAction={(key) => {
            onOpenChange(false);
            void navigate(`/w/${String(key)}`);
          }}
          renderEmptyState={() => (
            <p className="p-3 text-text-muted">
              <Trans id="shell.palette.empty">Nothing found</Trans>
            </p>
          )}
          // No scroll of its own: a long list scrolls the dialog, which holds the search field, so the scrolling
          // region has something a keyboard can reach.
          className="p-2 outline-none"
        >
          {(workspace: Workspace) => (
            <ListBoxItem
              id={workspace.id}
              textValue={workspace.name}
              className="min-h-6 pointer-coarse:min-h-11 cursor-default rounded-sm px-3 py-2 outline-none data-[focused]:bg-highlight"
            >
              <DirText>{workspace.name}</DirText>
              <ArchivedMark choice={workspace} />
            </ListBoxItem>
          )}
        </ListBox>
      </Autocomplete>
    </Dialog>
  );
}
