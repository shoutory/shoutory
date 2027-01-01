import { useLingui } from "@lingui/react/macro";
import { Header, Menu, MenuItem, MenuSection, MenuTrigger, Popover } from "react-aria-components";
import { useNavigate } from "react-router";
import { Button } from "../ui/button";
import { Icon } from "../ui/icon";
import type { MenuItem as Item } from "./menu";

export interface MoreSection {
  readonly id: string;
  readonly name: string;
  readonly links: readonly Item[];
}

// Below 768 px the bottom bar keeps its few links and this menu, so it stays one row; the rest of the links are here.
// React Aria opens it from the keyboard, closes it with Escape and gives focus back to the button.
export function MoreMenu({ sections }: { sections: readonly MoreSection[] }) {
  const { t } = useLingui();
  const navigate = useNavigate();
  return (
    <MenuTrigger>
      <Button
        data-testid="nav-more"
        className="max-md:flex-col max-md:gap-0 max-md:px-2 max-md:text-sm md:hidden"
      >
        <Icon name="more" />
        {t({ id: "shell.nav.more", message: "More" })}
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
            <MenuSection key={section.id} id={section.id}>
              <Header className="px-3 pt-2 text-sm font-medium text-text-muted">{section.name}</Header>
              {section.links.map((link) => (
                <MenuItem
                  key={link.key}
                  id={link.to}
                  textValue={link.label}
                  data-testid={`nav-more-${link.key}`}
                  className="flex min-h-11 items-center gap-3 rounded-sm px-3 text-md text-text outline-none data-[focused]:bg-surface-2"
                >
                  <Icon name={link.icon} />
                  {link.label}
                </MenuItem>
              ))}
            </MenuSection>
          ))}
        </Menu>
      </Popover>
    </MenuTrigger>
  );
}
