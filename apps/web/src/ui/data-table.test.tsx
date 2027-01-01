import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { act } from "react";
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

function open(phone: boolean) {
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
