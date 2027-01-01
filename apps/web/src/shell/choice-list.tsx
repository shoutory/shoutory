import { Trans } from "@lingui/react/macro";
import { Collection, Header, ListBox, ListBoxItem, ListBoxSection, Popover } from "react-aria-components";
import { DirText } from "../ui/dir-text";

/** A workspace, or a page of the organization, whose id is then its address. */
export interface Choice {
  id: string;
  name: string;
  archived_at?: string | null;
  testId?: string;
}

export type Entry = Choice | { id: string; name: string | undefined; items: Choice[] };

export const ArchivedMark = ({ choice }: { choice: Choice }) =>
  choice.archived_at ? (
    <span className="text-sm text-text-muted">
      {" "}
      <Trans id="shell.archived_mark">(Archived)</Trans>
    </span>
  ) : null;

const row = (choice: Choice) => (
  <ListBoxItem
    id={choice.id}
    textValue={choice.name}
    {...(choice.testId ? { "data-testid": choice.testId } : {})}
    className="min-h-6 pointer-coarse:min-h-11 cursor-default rounded-sm px-3 py-2 outline-none data-[focused]:bg-highlight"
  >
    <DirText>{choice.name}</DirText>
    <ArchivedMark choice={choice} />
  </ListBoxItem>
);

/** One choice, or a group of them under its name where it has one: what a list of the switcher draws. */
export const drawEntry = (entry: Entry) =>
  "items" in entry ? (
    <ListBoxSection id={entry.id}>
      {entry.name === undefined ? null : (
        <Header className="px-3 pt-2 text-sm text-text-muted">
          <DirText>{entry.name}</DirText>
        </Header>
      )}
      <Collection items={entry.items}>{row}</Collection>
    </ListBoxSection>
  ) : (
    row(entry)
  );

export function ChoiceList() {
  return (
    <Popover className="w-(--trigger-width) rounded-md border border-border bg-surface shadow-lg">
      <ListBox className="max-h-72 overflow-auto p-2 outline-none">{drawEntry}</ListBox>
    </Popover>
  );
}
