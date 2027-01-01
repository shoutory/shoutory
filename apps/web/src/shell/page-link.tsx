import { useContext } from "react";
import { Link, matchRoutes, UNSAFE_DataRouterContext, useLocation } from "react-router";
import { isChunkFailure } from "../stale-chunk";
import { CHOSEN_LOOK } from "../ui/button";
import { Icon, type IconName } from "../ui/icon";
import type { Page } from "./menu";

// A link to a page that loads its code when opened starts that download as soon as the pointer or the keyboard reaches
// it, so the click finds it loaded. React Router's own prefetch belongs to its framework mode and is absent here.
function usePrefetch() {
  const router = useContext(UNSAFE_DataRouterContext)?.router;
  return (to: string) => {
    const lazy = matchRoutes(router?.routes ?? [], to)?.at(-1)?.route.lazy;
    if (typeof lazy !== "function") return;
    lazy().catch((error: unknown) => {
      // The click that follows asks again and reaches the error page, so a failed prefetch is not reported twice.
      if (!isChunkFailure(error)) throw error;
    });
  };
}

/** A link of the menu or of tabs: the chosen look where one is, and a quieter fill under the pointer elsewhere. */
export const CHOSEN =
  "rounded-md border border-transparent transition-colors duration-100 outline-offset-2 focus-visible:outline-2 focus-visible:outline-focus " +
  `not-aria-[current]:hover:bg-surface-2 ${CHOSEN_LOOK}`;

/** A link of the menu or of a section's tabs. `here` marks an item one of whose other pages is open. */
export function PageLink({
  page,
  className,
  testId,
  here = false,
  mark,
  icon,
}: {
  page: Page;
  className: string;
  testId: string;
  here?: boolean;
  mark?: React.ReactNode;
  /** A menu's item stands with its icon; a section's tab has none. */
  icon?: IconName;
}) {
  const prefetch = usePrefetch();
  const { pathname } = useLocation();
  const current = pathname === page.to ? "page" : here ? "true" : undefined;
  return (
    <Link
      to={page.to}
      data-testid={testId}
      aria-current={current}
      onPointerEnter={() => prefetch(page.to)}
      onFocus={() => prefetch(page.to)}
      className={className}
    >
      {icon ? <Icon name={icon} /> : null}
      {page.label}
      {mark}
    </Link>
  );
}
