import { useLingui } from "@lingui/react/macro";
import { useId, useState } from "react";
import { useLocation } from "react-router";
import { Button, buttonLook } from "../ui/button";
import { Dialog } from "../ui/dialog";
import { Icon } from "../ui/icon";
import { PHONE, TABLET, useMediaQuery } from "../ui/use-media-query";
import { GROUPS, type Group, itemAt, type MenuItem, useMenu } from "./menu";
import { MoreMenu } from "./more-menu";
import { CHOSEN, PageLink } from "./page-link";

// In the phone's bar the icon stands over its word, so that five items fit a narrow screen.
const IN_BAR =
  "max-md:min-w-0 max-md:flex-1 max-md:flex-col max-md:justify-center max-md:gap-0 max-md:px-1 max-md:text-center max-md:text-sm";
const ITEM = `flex min-h-6 pointer-coarse:min-h-11 items-center gap-3 px-3 ${CHOSEN} ${IN_BAR}`;
// New post is what the app is for, so it leads wherever the menu shows it.
const COMPOSE = `${buttonLook("primary")} ${IN_BAR}`;

function Item({ item, here }: { item: MenuItem; here: boolean }) {
  const look = item.key === "new-post" ? COMPOSE : ITEM;
  return (
    <PageLink
      page={item}
      icon={item.icon}
      here={here}
      testId={`nav-${item.key}`}
      className={item.bar ? look : `${look} max-md:hidden`}
    />
  );
}

function useGroupNames(): Record<Group, string> {
  const { t } = useLingui();
  return {
    today: t({ id: "shell.group.today", message: "Today" }),
    publishing: t({ id: "shell.group.publishing", message: "Publishing" }),
    library: t({ id: "shell.group.library", message: "Library" }),
    clients: t({ id: "shell.group.clients", message: "Clients" }),
    workspace: t({ id: "shell.group.workspace", message: "Workspace" }),
  };
}

function RailGroup({ name, items, here }: { name: string; items: readonly MenuItem[]; here?: string }) {
  const id = useId();
  return (
    // biome-ignore lint/a11y/useSemanticElements: a fieldset would group form fields; these are links
    <div role="group" aria-labelledby={id} className="max-md:contents md:flex md:flex-col">
      <span id={id} className="px-3 pt-2 text-sm font-medium text-text-muted max-md:hidden">
        {name}
      </span>
      {items.map((item) => (
        <Item key={item.key} item={item} here={item.key === here} />
      ))}
    </div>
  );
}

/** The menu's items in their groups, and which one the address belongs to. */
function useGrouped(phone: boolean) {
  const items = useMenu();
  const { pathname } = useLocation();
  const compose = items.find((item) => item.key === "new-post");
  // The bar reads Home, Calendar, New post, Posts: there New post stands among the first group's links.
  const placed = items.flatMap((item): MenuItem[] => {
    if (item.key === "new-post") return [];
    return phone && compose && item.key === "calendar" ? [item, { ...compose, group: "today" }] : [item];
  });
  const groups = GROUPS.map((group) => ({
    group,
    items: placed.filter((item) => item.group === group),
  })).filter((one) => one.items.length > 0);
  return { groups, compose, here: itemAt(items, pathname)?.key };
}

// Below 768 px the bar is one row of the items marked for it and More, which holds the rest under the same headings.
// From 768 px every item stands under its heading, and New post above them as a button.
function MainNav() {
  const { t } = useLingui();
  const names = useGroupNames();
  const phone = useMediaQuery(PHONE);
  const { groups, compose, here } = useGrouped(phone);
  return (
    <nav
      aria-label={t({ id: "shell.nav_label", message: "Main navigation" })}
      className="fixed inset-x-0 bottom-0 z-30 flex items-center gap-1 border-t border-border bg-surface px-3 py-3 max-md:min-h-(--bottom-bar) md:static md:flex-col md:items-stretch md:gap-3 md:border-t-0 lg:border-e"
    >
      {compose && !phone ? <Item item={compose} here={false} /> : null}
      {groups.map(({ group, items }) => (
        <RailGroup key={group} name={names[group]} items={items} {...(here ? { here } : {})} />
      ))}
      <MoreMenu
        sections={groups
          .map(({ group, items }) => ({
            id: group,
            name: names[group],
            links: items.filter((item) => !item.bar),
          }))
          .filter((section) => section.links.length > 0)}
      />
    </nav>
  );
}

/** The menu beside the page. Between a phone and a desk there is no room for it: the top bar's button opens it. */
export function Rail() {
  return useMediaQuery(TABLET) ? null : <MainNav />;
}

export function MenuButton() {
  const { t } = useLingui();
  const { pathname } = useLocation();
  // Open only on the page it was opened on, so that going to a page closes it.
  const [openedOn, setOpenedOn] = useState<string>();
  const words = t({ id: "shell.menu", message: "Menu" });
  if (!useMediaQuery(TABLET)) return null;
  return (
    <>
      <Button data-testid="menu-open" onPress={() => setOpenedOn(pathname)}>
        <Icon name="menu" />
        {words}
      </Button>
      <Dialog
        title={words}
        isOpen={openedOn === pathname}
        onOpenChange={(open) => setOpenedOn(open ? pathname : undefined)}
      >
        <MainNav />
      </Dialog>
    </>
  );
}
