import type { ElementType, HTMLAttributes, Ref } from "react";

const SURFACE = "w-full rounded-md border border-border bg-surface";

/** The look of a card, for an element that cannot be one, such as an item of a react-aria list. */
export const CARD = `${SURFACE} max-w-2xl`;

interface Props extends HTMLAttributes<HTMLElement> {
  readonly as?: "div" | "li" | "section" | "article";
  /** For a card that holds a table, which takes the width of its place. */
  readonly wide?: boolean;
  readonly ref?: Ref<HTMLElement> | undefined;
}

/** A surface around one thing. Its width is bounded, so that short content does not run across a wide screen. */
export function Card({ as = "div", wide = false, className = "", ...rest }: Props) {
  const Tag = as as ElementType;
  return <Tag className={`${wide ? SURFACE : CARD} p-4 ${className}`} {...rest} />;
}
