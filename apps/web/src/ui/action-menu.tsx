import { useLingui } from "@lingui/react/macro";
import { Menu, MenuItem, MenuTrigger, Popover, Text } from "react-aria-components";
import { Button } from "./button";
import { Icon } from "./icon";
import { Named } from "./tooltip";

export interface MenuAction {
  readonly id: string;
  readonly label: string;
  readonly onAction: () => void;
  readonly testId?: string | undefined;
  readonly danger?: boolean | undefined;
  /** Why it cannot be used now. */
  readonly reason?: string | undefined;
}

/** The menu of a row or a card: an icon that says, to a screen reader, whose actions it holds. */
export function ActionMenu({ name, actions }: { name: string; actions: readonly MenuAction[] }) {
  const { t } = useLingui();
  const words = t({ id: "ui.table.actions", message: "Actions" });
  return (
    <MenuTrigger>
      <Named name={words}>
        <Button data-testid="action-menu" alone>
          <Icon name="more" />
          <span className="sr-only">
            {words} {name}
          </span>
        </Button>
      </Named>
      <Popover className="rounded-md border border-border bg-surface shadow-lg">
        <Menu className="flex flex-col p-2 outline-none">
          {actions.map((action) => (
            <MenuItem
              key={action.id}
              id={action.id}
              data-testid={action.testId}
              textValue={action.label}
              isDisabled={action.reason !== undefined}
              onAction={action.onAction}
              className={`flex min-h-11 flex-col justify-center rounded-sm px-3 text-md outline-none data-[focused]:bg-surface-2 data-[disabled]:text-text-muted ${
                action.danger ? "text-danger" : "text-text"
              }`}
            >
              <Text slot="label">{action.label}</Text>
              {action.reason === undefined ? null : (
                <Text slot="description" className="text-sm text-text-muted">
                  {action.reason}
                </Text>
              )}
            </MenuItem>
          ))}
        </Menu>
      </Popover>
    </MenuTrigger>
  );
}
