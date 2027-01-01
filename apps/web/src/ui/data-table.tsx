import { Trans } from "@lingui/react/macro";
import type { ComponentType, ReactNode, Ref, RefCallback } from "react";
import { Menu, MenuItem, MenuTrigger, Popover } from "react-aria-components";
import { Button } from "./button";
import { Card } from "./card";
import { PHONE, useMediaQuery } from "./use-media-query";

export interface Column<Row> {
  readonly id: string;
  readonly header: string;
  readonly cell: (row: Row) => ReactNode;
  /** The column that names its row. */
  readonly rowHeader?: boolean;
  /** For the cells of a wide table. */
  readonly className?: string;
  /** A row's card keeps its key fields only: a zero count, or a detail found behind the row's link, is left out. */
  readonly leftOutOfCard?: (row: Row) => boolean;
}

interface RowAction {
  readonly id: string;
  readonly label: string;
  readonly danger?: boolean;
  readonly onAction: () => void;
}

/** What a screen puts on a row, whichever way it is drawn. */
type RowProps = {
  readonly ref?: Ref<HTMLElement> | RefCallback<HTMLElement>;
  /** Marks a row that stands out, on either width. */
  readonly className?: string | undefined;
  readonly [data: `data-${string}`]: string | undefined;
};

interface Props<Row> {
  /** What the table lists; it names the table. */
  label: string;
  /** The id of a heading on the screen that says the same, which then names the wide table. */
  labelledBy?: string;
  /** The caption alone names the wide table, where the region around it is read with the same words. */
  captionNames?: boolean;
  /** For a screen whose heading and region name already say what is listed, so a caption would say it again. */
  uncaptioned?: boolean;
  rows: readonly Row[];
  rowId: (row: Row) => string;
  /** The words that tell one row's actions from another's to a screen reader. */
  rowName?: (row: Row) => string;
  columns: readonly Column<Row>[];
  actions?: (row: Row) => readonly RowAction[];
  /** Names the table's region, which is there on every width. */
  testId?: string;
  /** The media query under which rows are cards, for a table too wide for more than a phone. */
  cardsAt?: string;
  rowProps?: (row: Row) => RowProps;
  /** Holds what several cells of one row share; it must draw no element of its own. */
  rowScope?: ComponentType<{ row: Row; children: ReactNode }>;
  /** What a row has opened under itself, across its whole width; nothing while it is closed. */
  detail?: (row: Row) => ReactNode;
  /** Names the wide table itself, where the region's name is already taken. */
  tableTestId?: string;
}

// What names a row is written heavier, a link of it too, which would otherwise keep the weight of a link.
const NAME = "font-semibold [&_a]:font-semibold";
const HEAD = "p-3 text-start text-sm font-semibold text-text-muted";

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

function Scoped<Row>({ table, row, children }: { table: Props<Row>; row: Row; children: ReactNode }) {
  const Scope = table.rowScope;
  return Scope ? <Scope row={row}>{children}</Scope> : children;
}

function CardRow<Row>({ table, row }: { table: Props<Row>; row: Row }) {
  const offered = table.actions?.(row) ?? [];
  const { className = "", ...marks } = table.rowProps?.(row) ?? {};
  return (
    <li {...(marks as object)}>
      <Card className={`flex flex-col gap-3 ${className}`}>
        <dl className="flex flex-col gap-2">
          {table.columns.map((column) => {
            const value = column.leftOutOfCard?.(row) ? null : column.cell(row);
            return value === null ? null : (
              <div key={column.id} className="flex flex-col">
                <dt className="text-sm text-text-muted">{column.header}</dt>
                <dd className={`min-w-0 wrap-anywhere ${column.rowHeader ? NAME : ""}`}>{value}</dd>
              </div>
            );
          })}
        </dl>
        {offered.length > 0 ? <ActionMenu name={table.rowName?.(row) ?? ""} actions={offered} /> : null}
        {table.detail?.(row)}
      </Card>
    </li>
  );
}

function CardList<Row>(table: Props<Row>) {
  return (
    <ul aria-label={table.label} data-testid={table.testId} className="flex flex-col gap-3">
      {table.rows.map((row) => (
        <Scoped key={table.rowId(row)} table={table} row={row}>
          <CardRow table={table} row={row} />
        </Scoped>
      ))}
    </ul>
  );
}

function GridHead<Row>({ columns, actions }: Props<Row>) {
  return (
    <thead className="bg-surface-2">
      <tr>
        {columns.map((column) => (
          <th key={column.id} scope="col" className={HEAD}>
            {column.header}
          </th>
        ))}
        {actions ? (
          <th scope="col" className={HEAD}>
            <Trans id="ui.table.actions">Actions</Trans>
          </th>
        ) : null}
      </tr>
    </thead>
  );
}

function GridRow<Row>({ table, row }: { table: Props<Row>; row: Row }) {
  const { className = "", ...marks } = table.rowProps?.(row) ?? {};
  return (
    <tr {...(marks as object)} className={`border-b border-border ${className}`}>
      {table.columns.map((column) => {
        const Cell = column.rowHeader ? "th" : "td";
        return (
          <Cell
            key={column.id}
            scope={column.rowHeader ? "row" : undefined}
            className={`p-3 text-start align-top ${column.rowHeader ? NAME : "font-normal"} ${column.className ?? ""}`}
          >
            {column.cell(row)}
          </Cell>
        );
      })}
      {table.actions ? (
        <td className="p-3 align-top">
          <div className="flex flex-wrap gap-3">
            {table.actions(row).map((action) => (
              <Button key={action.id} rank={action.danger ? "danger" : "quiet"} onPress={action.onAction}>
                {action.label}
              </Button>
            ))}
          </div>
        </td>
      ) : null}
    </tr>
  );
}

function Detail<Row>({ table, row }: { table: Props<Row>; row: Row }) {
  const detail = table.detail?.(row);
  if (!detail) return null;
  return (
    <tr className="border-b border-border">
      <td colSpan={table.columns.length + (table.actions ? 1 : 0)} className="p-3">
        {detail}
      </td>
    </tr>
  );
}

function Grid<Row>(table: Props<Row>) {
  return (
    // A section with its role said, so what looks for either finds the region. Positioned, so hidden words inside it
    // stay in the scroll box instead of widening the page.
    <section
      // biome-ignore lint/a11y/noRedundantRoles: the role is read from the attribute
      role="region"
      aria-label={table.label}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrolling region has to take the keyboard to be scrolled
      tabIndex={0}
      data-testid={table.testId}
      className="relative overflow-x-auto"
    >
      <table
        aria-label={table.labelledBy || table.captionNames ? undefined : table.label}
        aria-labelledby={table.labelledBy}
        data-testid={table.tableTestId}
        className="w-full text-md"
      >
        {table.uncaptioned ? null : <caption className="sr-only">{table.label}</caption>}
        <GridHead {...table} />
        <tbody>
          {table.rows.map((row) => (
            <Scoped key={table.rowId(row)} table={table} row={row}>
              <GridRow table={table} row={row} />
              <Detail table={table} row={row} />
            </Scoped>
          ))}
        </tbody>
      </table>
    </section>
  );
}

/** A table on a wide screen; on a phone a list of cards with the actions in a menu, so no page scrolls sideways. */
export function DataTable<Row>(props: Props<Row>) {
  return useMediaQuery(props.cardsAt ?? PHONE) ? <CardList {...props} /> : <Grid {...props} />;
}
