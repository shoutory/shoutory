import type { ElementType, HTMLAttributes, ReactNode, Ref } from "react";
import { ActionMenu, type MenuAction } from "./action-menu";
import { Button } from "./button";

const SURFACE = "w-full rounded-lg border border-border bg-surface p-4 md:p-5";

/** The look of a card, for an element that cannot be one, such as an item of a react-aria list. */
export const CARD = `${SURFACE} max-w-2xl`;

/** What a card that opens something does under the pointer. */
export const CARD_OPENS = "transition-colors duration-100 hover:border-border-control";

interface Props extends HTMLAttributes<HTMLElement> {
  readonly as?: "div" | "li" | "section" | "article";
  /** For a card that holds a table, which takes the width of its place. */
  readonly wide?: boolean;
  /** Its parts stand side by side, such as a name and its actions, and wrap where there is no room. */
  readonly row?: boolean;
  /** It opens something, so it answers the pointer. */
  readonly opens?: boolean;
  readonly ref?: Ref<HTMLElement> | undefined;
}

/** A surface around one thing. Its width is bounded, so that short content does not run across a wide screen. */
export function Card({
  as = "div",
  wide = false,
  row = false,
  opens = false,
  className = "",
  ...rest
}: Props) {
  const Tag = as as ElementType;
  const parts = `flex gap-3 ${row ? "flex-wrap" : "flex-col"}`;
  return (
    <Tag className={`${wide ? SURFACE : CARD} ${parts} ${opens ? CARD_OPENS : ""} ${className}`} {...rest} />
  );
}

/** A card's title, at 16 px and 600, as the heading its place asks for. */
export function CardTitle({
  as: Tag = "h2",
  className = "",
  ...rest
}: HTMLAttributes<HTMLHeadingElement> & { readonly as?: "h2" | "h3" }) {
  return <Tag className={`text-md font-semibold wrap-anywhere ${className}`} {...rest} />;
}

/** Cards side by side in columns of at least 18rem, those of a row as tall as each other. */
export function CardGrid({ className = "", ...rest }: HTMLAttributes<HTMLUListElement>) {
  return (
    <ul
      className={`grid grid-cols-[repeat(auto-fill,minmax(min(18rem,100%),1fr))] gap-3 ${className}`}
      {...rest}
    />
  );
}

export interface CardAction extends MenuAction {
  /** Of the one shown: it runs, and takes no second press. */
  readonly busy?: boolean | undefined;
}

// The one action a card shows.
function Shown({ action }: { action: CardAction }) {
  const { testId, danger, busy = false, reason, onAction, label } = action;
  return (
    <Button
      data-testid={testId}
      rank={danger ? "danger" : "quiet"}
      busy={busy}
      {...(reason === undefined ? {} : { "aria-disabled": true, reason })}
      onPress={onAction}
    >
      {label}
    </Button>
  );
}

/** What can be done with a card: the first action in sight and the rest in a menu. */
export function CardActions({
  name,
  actions,
  ref,
  children,
}: {
  /** The card's name, which tells its menu from another's. */
  name: string;
  actions: readonly CardAction[];
  ref?: Ref<HTMLDivElement> | undefined;
  /** What else stands on the actions' line. */
  children?: ReactNode;
}) {
  const [first, ...rest] = actions;
  return (
    <div ref={ref} className="flex flex-wrap items-center gap-3">
      {first === undefined ? null : <Shown action={first} />}
      {rest.length === 0 ? null : <ActionMenu name={name} actions={rest} />}
      {children}
    </div>
  );
}
