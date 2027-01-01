import type { ReactNode } from "react";
import { useLocation, useNavigate } from "react-router";
import { Select } from "../ui/select";
import { UNDER_DESK, useMediaQuery } from "../ui/use-media-query";
import { type MenuItem, useMenu } from "./menu";
import { CHOSEN, PageLink } from "./page-link";

/** One of a section's tabs, and of the settings list. */
export const TAB = `inline-flex min-h-6 pointer-coarse:min-h-11 items-center px-3 ${CHOSEN}`;

function Links({ section, className }: { section: MenuItem; className: string }) {
  return (
    <nav aria-label={section.label} className={className}>
      {section.tabs.map((tab) => (
        <PageLink key={tab.key} page={tab} testId={`tab-${tab.key}`} className={TAB} />
      ))}
    </nav>
  );
}

// Under a desk there is no room for the list beside the page, and as tabs it would take half the screen.
function Choose({ section }: { section: MenuItem }) {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  return (
    <nav aria-label={section.label}>
      <Select
        testId="settings-page"
        label={section.label}
        hideLabel
        value={pathname}
        onChange={(to) => void navigate(to)}
        options={section.tabs.map((tab) => ({ value: tab.to, label: tab.label }))}
      />
    </nav>
  );
}

/**
 * A page with the other pages of its menu item: tabs over it, or for Settings a list at its start side, which under a
 * desk is a select. Only on those pages themselves. The page keeps its place in the tree, so a turned screen loses
 * nothing typed into it.
 */
export function SectionFrame({ children }: { children: ReactNode }) {
  const { pathname } = useLocation();
  const narrow = useMediaQuery(UNDER_DESK);
  const found = useMenu().find((item) => item.tabs.some((tab) => tab.to === pathname));
  const section = found && found.tabs.length > 1 ? found : undefined;
  const settings = section?.key === "settings";
  const beside = settings && !narrow;
  return (
    <div
      className={beside ? "grid grid-cols-[14rem_minmax(0,1fr)] items-start gap-6" : "flex flex-col gap-6"}
    >
      {section === undefined ? null : beside ? (
        <Links section={section} className="flex flex-col gap-1" />
      ) : settings ? (
        <Choose section={section} />
      ) : (
        <Links section={section} className="flex flex-wrap gap-1" />
      )}
      <div className="flex min-w-0 flex-col gap-6">{children}</div>
    </div>
  );
}
