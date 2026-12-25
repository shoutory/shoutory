import { useLingui } from "@lingui/react/macro";
import type { ReactNode } from "react";
import { Menu, MenuItem, MenuTrigger, Popover } from "react-aria-components";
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

// Below 768 px the bottom bar keeps three links and this menu, so it stays one row; the rest of the links are here.
// React Aria opens it from the keyboard, closes it with Escape and gives focus back to the button.
export function MoreMenu({ links }: { links: readonly MoreLink[] }) {
  const { t } = useLingui();
  const navigate = useNavigate();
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
          {links.map((link) => (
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
        </Menu>
      </Popover>
    </MenuTrigger>
  );
}
