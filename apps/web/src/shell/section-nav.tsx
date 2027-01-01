import { useLocation } from "react-router";
import { useMenu } from "./menu";
import { CHOSEN, PageLink } from "./page-link";

/** One of a section's tabs, and of the settings list. */
export const TAB = `inline-flex min-h-6 pointer-coarse:min-h-11 items-center px-3 ${CHOSEN}`;

/** The pages inside the menu item one is on: tabs, or the inner list of Settings. Only on those pages themselves. */
export function SectionNav() {
  const { pathname } = useLocation();
  const section = useMenu().find((item) => item.tabs.some((tab) => tab.to === pathname));
  if (section === undefined || section.tabs.length < 2) return null;
  return (
    <nav aria-label={section.label} className="flex flex-wrap gap-1 px-5 pt-5">
      {section.tabs.map((tab) => (
        <PageLink key={tab.key} page={tab} testId={`tab-${tab.key}`} className={TAB} />
      ))}
    </nav>
  );
}
