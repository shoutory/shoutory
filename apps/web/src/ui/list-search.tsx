import { useLingui } from "@lingui/react/macro";
import type { ReactNode } from "react";
import { SearchBox } from "./search-box";

/**
 * The search above a list: it asks the page for the words only when the person submits or clears, and while the answer
 * is still to come the list under it is marked busy, so no count or "no match" is claimed early.
 */
export function ListSearch({
  label,
  testId,
  q,
  pending,
  onSearch,
  children,
}: {
  label: string;
  testId: string;
  q: string;
  pending: boolean;
  onSearch: (q: string) => void;
  children: ReactNode;
}) {
  const { t } = useLingui();
  return (
    <>
      <SearchBox
        label={label}
        clearLabel={t({ id: "search.clear", message: "Clear the search" })}
        submitLabel={t({ id: "search.submit", message: "Search" })}
        testId={testId}
        initial={q}
        maxLength={64}
        onSearch={onSearch}
      />
      <div aria-busy={pending} data-testid={`${testId}-results`} data-pending={pending}>
        {children}
      </div>
    </>
  );
}
