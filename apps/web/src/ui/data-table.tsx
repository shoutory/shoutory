import { Trans } from "@lingui/react/macro";
import type { ReactNode } from "react";
import { Menu, MenuItem, MenuTrigger, Popover } from "react-aria-components";
import { Button } from "./button";
import { Card } from "./card";
import { useMediaQuery } from "./use-media-query";

export interface Column<Row> {
  readonly id: string;
  readonly header: string;
  readonly cell: (row: Row) => ReactNode;
}

export interface RowAction {
  readonly id: string;
  readonly label: string;
  readonly danger?: boolean;
  readonly onAction: () => void;
}

interface Props<Row> {
  /** What the table lists; it names the table. */
  label: string;
  rows: readonly Row[];
  rowId: (row: Row) => string;
  /** The words that tell one row's actions from another's to a screen reader. */
  rowName: (row: Row) => string;
  columns: readonly Column<Row>[];
  actions?: (row: Row) => readonly RowAction[];
}

const PHONE = "(width < 48rem)";

function ActionMenu({ name, actions }: { name: string; actions: readonly RowAction[] }) {
  return (
    <MenuTrigger>
      <Button className="self-start">
        <Trans id="ui.table.actions">Actions</Trans>
        <span className="sr-only"> {name}</span>
      </Button>
      <Popover className="rounded-md border border-border bg-surface shadow-lg">
        <Menu className="flex flex-col p-2 outline-none">
          {actions.map((action) => (
            <MenuItem
              key={action.id}
              id={action.id}
              onAction={action.onAction}
              className={`flex min-h-11 items-center rounded-sm px-3 text-md outline-none data-[focused]:bg-surface-2 ${
                action.danger ? "text-danger" : "text-text"
              }`}
            >
              {action.label}
            </MenuItem>
          ))}
        </Menu>
      </Popover>
    </MenuTrigger>
  );
}

function CardList<Row>({ label, rows, rowId, rowName, columns, actions }: Props<Row>) {
  return (
    <ul aria-label={label} className="flex flex-col gap-3">
      {rows.map((row) => {
        const offered = actions?.(row) ?? [];
        return (
          <li key={rowId(row)}>
            <Card className="flex flex-col gap-3">
              <dl className="flex flex-col gap-2">
                {columns.map((column) => (
                  <div key={column.id} className="flex flex-col">
                    <dt className="text-sm text-text-muted">{column.header}</dt>
                    <dd className="min-w-0 wrap-anywhere">{column.cell(row)}</dd>
                  </div>
                ))}
              </dl>
              {offered.length > 0 ? <ActionMenu name={rowName(row)} actions={offered} /> : null}
            </Card>
          </li>
        );
      })}
    </ul>
  );
}

function Grid<Row>({ label, rows, rowId, columns, actions }: Props<Row>) {
  return (
    // biome-ignore lint/a11y/useSemanticElements: a fieldset would group form fields; this is a scrolling region
    // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrolling region has to take the keyboard to be scrolled
    <div role="group" aria-label={label} tabIndex={0} className="overflow-x-auto">
      <table aria-label={label} className="w-full text-sm">
        <thead className="bg-surface-2">
          <tr>
            {columns.map((column) => (
              <th key={column.id} scope="col" className="p-3 text-start font-medium">
                {column.header}
              </th>
            ))}
            {actions ? (
              <th scope="col" className="p-3 text-start font-medium">
                <Trans id="ui.table.actions">Actions</Trans>
              </th>
            ) : null}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={rowId(row)} className="border-b border-border">
              {columns.map((column) => (
                <td key={column.id} className="p-3 align-top">
                  {column.cell(row)}
                </td>
              ))}
              {actions ? (
                <td className="p-3 align-top">
                  <div className="flex flex-wrap gap-3">
                    {actions(row).map((action) => (
                      <Button
                        key={action.id}
                        rank={action.danger ? "danger" : "quiet"}
                        onPress={action.onAction}
                      >
                        {action.label}
                      </Button>
                    ))}
                  </div>
                </td>
              ) : null}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** A table on a wide screen; on a phone a list of cards with the actions in a menu, so no page scrolls sideways. */
export function DataTable<Row>(props: Props<Row>) {
  return useMediaQuery(PHONE) ? <CardList {...props} /> : <Grid {...props} />;
}
