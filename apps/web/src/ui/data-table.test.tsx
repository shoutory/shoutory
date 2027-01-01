import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { act, type ComponentProps, createContext, type ReactNode, useContext } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { click } from "../../test/support/app";
import { DataTable } from "./data-table";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
beforeAll(() => {
  i18n.loadAndActivate({ locale: "en", messages: {} });
});
afterEach(() => {
  act(() => root?.unmount());
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

interface Row {
  id: string;
  name: string;
  scope: string;
}
const ROWS: Row[] = [{ id: "k1", name: "Build key", scope: "Read posts" }];

function open(phone: boolean, extra: Partial<ComponentProps<typeof DataTable<Row>>> = {}) {
  vi.spyOn(window, "matchMedia").mockImplementation(
    () => ({ matches: phone, addEventListener: vi.fn(), removeEventListener: vi.fn() }) as never,
  );
  const revoke = vi.fn();
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  act(() =>
    root?.render(
      <I18nProvider i18n={i18n}>
        <DataTable
          label="Keys"
          rows={ROWS}
          rowId={(row) => row.id}
          rowName={(row) => row.name}
          columns={[
            { id: "name", header: "Name", cell: (row) => row.name },
            { id: "scope", header: "Scope", cell: (row) => row.scope },
          ]}
          actions={(row) => [{ id: "revoke", label: "Revoke", danger: true, onAction: () => revoke(row.id) }]}
          {...extra}
        />
      </I18nProvider>,
    ),
  );
  return { host, revoke };
}

const press = (label: string) => {
  const found = [...document.querySelectorAll<HTMLElement>("button, [role=menuitem]")].find((one) =>
    one.textContent?.startsWith(label),
  );
  if (!found) throw new Error(`nothing to press says ${label}`);
  click(found);
};

describe("a table on a wide screen", () => {
  it("is a table with its actions as buttons in the row", () => {
    const { host, revoke } = open(false);
    expect([...host.querySelectorAll("th")].map((cell) => cell.textContent)).toContain("Scope");
    press("Revoke");
    expect(revoke).toHaveBeenCalledWith("k1");
  });
});

describe("a table on a phone", () => {
  it("is a list of cards that name each field, with the actions in a menu", async () => {
    const { host, revoke } = open(true);
    expect(host.querySelector("table")).toBeNull();
    const card = host.querySelector("ul > li");
    expect([...(card?.querySelectorAll("dt") ?? [])].map((term) => term.textContent)).toEqual([
      "Name",
      "Scope",
    ]);
    expect([...(card?.querySelectorAll("dd") ?? [])].map((value) => value.textContent)).toEqual([
      "Build key",
      "Read posts",
    ]);
    expect(card?.textContent).not.toContain("Revoke");
    press("Actions");
    await act(() => Promise.resolve());
    press("Revoke");
    expect(revoke).toHaveBeenCalledWith("k1");
  });
});

describe.each([
  { at: "a phone", phone: true, shown: ["Name"] },
  { at: "a wide screen", phone: false, shown: ["Name", "Scope"] },
])("a column its row leaves out of the card, on $at", ({ phone, shown }) => {
  it("stands only where there is room for it", () => {
    const { host } = open(phone, {
      columns: [
        { id: "name", header: "Name", cell: (row) => row.name },
        { id: "scope", header: "Scope", cell: (row) => row.scope, leftOutOfCard: () => true },
      ],
    });
    const named = [...host.querySelectorAll("dt, th")].map((term) => term.textContent);
    expect(named.filter((name) => name !== "Actions")).toEqual(shown);
  });
});

const Shared = createContext("");
function RowScope({ row, children }: { row: Row; children: ReactNode }) {
  return <Shared.Provider value={`of ${row.id}`}>{children}</Shared.Provider>;
}
const Said = () => <>{useContext(Shared)}</>;

const openRich = (phone: boolean) =>
  open(phone, {
    testId: "keys-region",
    rowProps: () => ({ "data-testid": "key-row", "data-key": "k1" }),
    rowScope: RowScope,
    columns: [
      { id: "name", header: "Name", rowHeader: true, cell: (row) => row.name },
      { id: "said", header: "Said", className: "min-w-52", cell: () => <Said /> },
    ],
  });

describe.each([
  { at: "a wide screen", phone: false },
  { at: "a phone", phone: true },
])("what a screen hangs on a table, on $at", ({ phone }) => {
  it("names its region and each row, and lets the cells of one row share what it holds", () => {
    const { host } = openRich(phone);
    expect(host.querySelectorAll('[data-testid="keys-region"]')).toHaveLength(1);
    const row = host.querySelector('[data-testid="key-row"]');
    expect(row?.getAttribute("data-key")).toBe("k1");
    expect(row?.textContent).toContain("of k1");
  });
});

describe("a card", () => {
  it("leaves out a field that holds nothing for its row", () => {
    const { host } = open(true, {
      columns: [
        { id: "name", header: "Name", cell: (row) => row.name },
        { id: "action", header: "Action", cell: () => null },
      ],
    });
    expect([...host.querySelectorAll("dt")].map((term) => term.textContent)).toEqual(["Name"]);
  });
});

describe.each([
  { at: "a wide screen", phone: false, holder: "tbody tr:nth-child(2) td[colspan]" },
  { at: "a phone", phone: true, holder: "li" },
])("what a row opens under itself, on $at", ({ phone, holder }) => {
  it("is drawn with its row", () => {
    const { host } = open(phone, { detail: (row) => <p>More of {row.id}</p> });
    expect(host.querySelector(holder)?.textContent).toContain("More of k1");
  });
});

describe("the parts of a wide table", () => {
  it("has a caption, a header for each row and the class a column asks for", () => {
    const { host } = openRich(false);
    expect(host.querySelector("caption")?.textContent).toBe("Keys");
    expect(host.querySelector('tbody th[scope="row"]')?.textContent).toBe("Build key");
    expect(host.querySelector("tbody td")?.className).toContain("min-w-52");
  });
});

describe("the look of a table", () => {
  const columns = [
    { id: "name", header: "Name", cell: (row: Row) => row.name, rowHeader: true },
    { id: "posts", header: "Posts", cell: () => "3", figure: true },
  ];

  it("has a head 40 high, muted on the second surface, and rows at least 52 that answer the pointer", () => {
    const { host } = open(false, { columns });
    expect(host.querySelector("thead")?.classList).toContain("bg-surface-2");
    for (const head of host.querySelectorAll("thead th"))
      for (const part of ["h-10", "text-sm", "text-text-muted"]) expect(head.classList).toContain(part);
    const row = host.querySelector("tbody tr") as HTMLElement;
    expect(row.classList).toContain("hover:bg-surface-2");
    for (const cell of row.children) expect(cell.classList).toContain("h-13");
  });

  it("sets a column of figures at the end side, head and cells", () => {
    const { host } = open(false, { columns });
    const [nameHead, figureHead] = host.querySelectorAll("thead th");
    const [name, figure] = host.querySelectorAll("tbody tr > *");
    for (const part of [figureHead, figure]) expect(part?.classList).toContain("text-end");
    for (const part of [nameHead, name]) expect(part?.classList).toContain("text-start");
  });
});

describe("the type of a table", () => {
  const columns = [
    { id: "name", header: "Name", cell: (row: Row) => <a href="#k1">{row.name}</a>, rowHeader: true },
    { id: "scope", header: "Scope", cell: (row: Row) => row.scope },
  ];

  it("writes its words at the body's size and its head at 600", () => {
    const { host } = open(false, { columns });
    expect(host.querySelector("table")?.classList).toContain("text-md");
    expect(host.querySelector("table")?.classList).not.toContain("text-sm");
    for (const head of host.querySelectorAll("thead th")) expect(head.classList).toContain("font-semibold");
  });

  it.each([
    ["wide", false, 'th[scope="row"]', "td"],
    ["card", true, "dd:first-of-type", "div:nth-of-type(2) dd"],
  ])("writes the name of a %s row at 600, a link of it too", (_name, phone, named, other) => {
    const { host } = open(phone, { columns });
    for (const part of ["font-semibold", "[&_a]:font-semibold"])
      expect(host.querySelector(named)?.classList).toContain(part);
    expect(host.querySelector(other)?.classList).not.toContain("font-semibold");
  });
});
