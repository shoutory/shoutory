import { useLingui } from "@lingui/react/macro";
import type { ReactNode } from "react";
import { Header, Menu, MenuItem, MenuSection, MenuTrigger, Popover } from "react-aria-components";
import { useNavigate } from "react-router";
import { Button } from "../ui/button";

export interface MoreLink {
  /** A stable name of the link, for the item's test id. */
  readonly key: string;
  readonly to: string;
  readonly label: string;
  /** What stands beside the label, such as the dot of something that needs the person. */
  readonly mark?: ReactNode;
}

export interface MoreSection {
  readonly id: string;
  /** The group's heading; the section `other` is only named by it, with no heading shown. */
  readonly name: string;
  readonly links: readonly MoreLink[];
}

// Below 768 px the bottom bar keeps its few links and this menu, so it stays one row; the rest of the links are here.
// React Aria opens it from the keyboard, closes it with Escape and gives focus back to the button.
export function MoreMenu({ sections }: { sections: readonly MoreSection[] }) {
  const { t } = useLingui();
  const navigate = useNavigate();
  const links = sections.flatMap((section) => section.links);
  return (
    <MenuTrigger>
      <Button data-testid="nav-more" className="md:hidden">
        {t({ id: "shell.nav.more", message: "More" })}
        {links.find((link) => link.mark)?.mark}
      </Button>
      <Popover
        placement="top end"
        className="max-h-[70dvh] overflow-y-auto rounded-md border border-border bg-surface shadow-lg"
      >
        <Menu
          aria-label={t({ id: "shell.nav.more_label", message: "More navigation" })}
          onAction={(to) => void navigate(String(to))}
          className="flex flex-col p-2 outline-none"
        >
          {sections.map((section) => (
            <MenuSection
              key={section.id}
              id={section.id}
              {...(section.id === "other" ? { "aria-label": section.name } : {})}
            >
              {section.id === "other" ? null : (
                <Header className="px-3 pt-2 text-xs text-text-muted">{section.name}</Header>
              )}
              {section.links.map((link) => (
                <MenuItem
                  key={link.key}
                  id={link.to}
                  textValue={link.label}
                  data-testid={`nav-more-${link.key}`}
                  className="flex min-h-11 items-center rounded-sm px-3 text-md text-text outline-none data-[focused]:bg-surface-2"
                >
                  {link.label}
                  {link.mark}
                </MenuItem>
              ))}
            </MenuSection>
          ))}
        </Menu>
      </Popover>
    </MenuTrigger>
  );
}
