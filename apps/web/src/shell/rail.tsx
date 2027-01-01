import { useLingui } from "@lingui/react/macro";
import { useContext, useId } from "react";
import { matchRoutes, NavLink, UNSAFE_DataRouterContext } from "react-router";
import { isChunkFailure } from "../stale-chunk";
import { buttonLook } from "../ui/button";
import { PHONE, useMediaQuery } from "../ui/use-media-query";
import { GROUPS, type Group, type RailLink, useMenuLinks } from "./menu";
import { MoreMenu } from "./more-menu";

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

// The current page has a fill, an outline and weight, so that it is found by more than a colour.
const ITEM =
  "flex min-h-6 pointer-coarse:min-h-11 items-center rounded-md border border-transparent px-3 " +
  "outline-offset-2 focus-visible:outline-2 focus-visible:outline-focus " +
  "aria-[current=page]:border-border-control aria-[current=page]:bg-surface-2 aria-[current=page]:font-semibold " +
  "max-md:min-w-0 max-md:flex-1 max-md:justify-center max-md:px-1 max-md:text-center max-md:text-sm";

function Item({ link, className = ITEM }: { link: RailLink; className?: string }) {
  const prefetch = usePrefetch();
  return (
    <NavLink
      to={link.to}
      data-testid={`nav-${link.key}`}
      {...(link.end ? { end: true } : {})}
      onPointerEnter={() => prefetch(link.to)}
      onFocus={() => prefetch(link.to)}
      className={link.bar ? className : `${className} max-md:hidden`}
    >
      {link.label}
      {link.mark}
    </NavLink>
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
    organization: t({ id: "shell.group.organization", message: "Organization" }),
    other: t({ id: "shell.nav.admin", message: "Admin" }),
  };
}

function RailGroup({ group, name, links }: { group: Group; name: string; links: readonly RailLink[] }) {
  const id = useId();
  const headed = group !== "other";
  return (
    // biome-ignore lint/a11y/useSemanticElements: a fieldset would group form fields; these are links
    <div
      role="group"
      aria-labelledby={headed ? id : undefined}
      className="max-md:contents md:flex md:flex-col"
    >
      {headed ? (
        <span id={id} className="px-3 pt-2 text-xs text-text-muted max-md:hidden">
          {name}
        </span>
      ) : null}
      {links.map((link) => (
        <Item key={link.key} link={link} />
      ))}
    </div>
  );
}

// Below 768 px the bar is one row of the links marked for it and More, which holds the rest under the same headings.
// From 768 px every link is in the side rail, and New post stands above the groups as a button.
export function Rail() {
  const { t } = useLingui();
  const names = useGroupNames();
  const links = useMenuLinks();
  const phone = useMediaQuery(PHONE);
  const compose = links.find((link) => link.key === "new-post");
  // The bar reads Home, Calendar, New post, Posts: there New post stands among the first group's links.
  const placed = links.flatMap((link): RailLink[] => {
    if (link.key === "new-post") return [];
    return phone && compose && link.key === "calendar" ? [link, { ...compose, group: "today" }] : [link];
  });
  const groups = GROUPS.map((group) => ({
    group,
    links: placed.filter((link) => link.group === group),
  })).filter((one) => one.links.length > 0);
  return (
    <nav
      aria-label={t({ id: "shell.nav_label", message: "Main navigation" })}
      className="fixed inset-x-0 bottom-0 z-30 flex items-center gap-1 border-t border-border bg-surface px-3 py-3 max-md:min-h-(--bottom-bar) md:static md:flex-col md:items-stretch md:gap-3 md:border-t-0 md:border-e"
    >
      {compose && !phone ? <Item link={compose} className={buttonLook("quiet")} /> : null}
      {groups.map(({ group, links: own }) => (
        <RailGroup key={group} group={group} name={names[group]} links={own} />
      ))}
      <MoreMenu
        sections={groups
          .map(({ group, links: own }) => ({
            id: group,
            name: names[group],
            links: own.filter((link) => !link.bar),
          }))
          .filter((section) => section.links.length > 0)}
      />
    </nav>
  );
}
