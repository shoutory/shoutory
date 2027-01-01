import { type Ref, useEffect, useId, useRef } from "react";
import { Button as AriaButton, type ButtonProps } from "react-aria-components";

export type ButtonRank = "primary" | "quiet" | "danger";

type Props = Omit<ButtonProps, "isDisabled"> & {
  /**
   * How much the button leads: a view has one primary action, `danger` ends or refuses something, the rest is quiet.
   * Without it a form's submit is primary and every other button quiet.
   */
  rank?: ButtonRank;
  /** The button cannot be used now: it stays focusable and says why through `reason`. */
  "aria-disabled"?: boolean;
  reason?: string;
  busy?: boolean;
  /** It shows an icon alone, so it is square. It then needs a name. */
  alone?: boolean;
  ref?: Ref<HTMLButtonElement>;
};

/**
 * The one look of what is chosen, a view, filter, tab or page: a fill, an outline and weight, so that the ring stays
 * focus alone. The pointer leaves it as it is.
 */
export const CHOSEN_LOOK =
  "aria-pressed:border-link aria-pressed:bg-highlight aria-pressed:text-text aria-pressed:font-semibold " +
  "aria-pressed:data-[hovered]:bg-highlight " +
  "aria-[current]:border-link aria-[current]:bg-highlight aria-[current]:text-text aria-[current]:font-semibold";

const FRAME =
  "inline-flex w-fit min-h-10 pointer-coarse:min-h-11 items-center justify-center gap-3 rounded-md border border-border-control " +
  `text-md font-medium outline-offset-2 focus-visible:outline-2 focus-visible:outline-focus ${CHOSEN_LOOK}`;
const BASE = `${FRAME} px-5`;
// An icon alone takes a square of the control's height.
const SQUARE = `${FRAME} min-w-10 pointer-coarse:min-w-11 px-3`;

// A link reads the pointer by CSS alone, a button by what React Aria says of it.
const RANKS: Record<ButtonRank, { look: string; hover: string; linkHover: string }> = {
  primary: {
    look: "bg-primary text-on-primary",
    hover: "data-[hovered]:shadow-[inset_0_0_0_1px_var(--color-on-primary)]",
    linkHover: "hover:shadow-[inset_0_0_0_1px_var(--color-on-primary)]",
  },
  quiet: {
    look: "bg-surface text-text",
    hover: "data-[hovered]:bg-surface-2",
    linkHover: "hover:bg-surface-2",
  },
  danger: {
    look: "bg-danger text-on-danger",
    hover: "data-[hovered]:shadow-[inset_0_0_0_1px_var(--color-on-danger)]",
    linkHover: "hover:shadow-[inset_0_0_0_1px_var(--color-on-danger)]",
  },
};

const PRESS =
  "transition-[translate,background-color,box-shadow] duration-100 ease-out data-[pressed]:translate-y-px";
const UNAVAILABLE = "bg-surface-2 text-text-muted cursor-not-allowed";

const CALLER_HANDLER = /^on(?:Press|Click|Key)/;

function withoutHandlers<T extends object>(props: T): T {
  return Object.fromEntries(Object.entries(props).filter(([name]) => !CALLER_HANDLER.test(name))) as T;
}

// A busy button keeps its rank, so that it still reads as the thing that was pressed.
function lookOf(rank: ButtonRank, unavailable: boolean, busy: boolean, base: string): string {
  if (busy) return `${base} ${RANKS[rank].look}`;
  if (unavailable) return `${base} ${UNAVAILABLE}`;
  return `${base} ${RANKS[rank].look} ${RANKS[rank].hover} ${PRESS}`;
}

/** For a link that stands among buttons: it takes the button's look, not a link's. */
export const buttonLook = (rank: ButtonRank) => `${BASE} ${RANKS[rank].look} ${RANKS[rank].linkHover}`;

function withLook(className: ButtonProps["className"], look: string): NonNullable<ButtonProps["className"]> {
  if (typeof className === "function") return (state) => `${look} ${className(state)}`;
  return className ? `${look} ${className}` : look;
}

function withMark(children: ButtonProps["children"]): ButtonProps["children"] {
  if (typeof children === "function") return children;
  return (
    <>
      <span
        aria-hidden="true"
        data-busy-mark
        className="size-4 shrink-0 animate-spin rounded-full border-2 border-current border-e-transparent"
      />
      {children}
    </>
  );
}

/** Never uses the native `disabled` state: it would drop focus and hide the reason. */
export function Button({
  "aria-disabled": unavailable = false,
  busy = false,
  rank,
  reason,
  className,
  children,
  ref: outer,
  alone = false,
  ...rest
}: Props) {
  const reasonId = useId();
  const ref = useRef<HTMLButtonElement | null>(null);
  const setRef = (node: HTMLButtonElement | null) => {
    ref.current = node;
    if (typeof outer === "function") outer(node);
    else if (outer) outer.current = node;
  };
  const explained = unavailable && reason !== undefined;
  const shown = rank ?? (rest.type === "submit" ? "primary" : "quiet");
  // React Aria drops `aria-busy` from the props it passes on, so a submitting button's state is set on the element.
  useEffect(() => {
    if (busy) ref.current?.setAttribute("aria-busy", "true");
    else ref.current?.removeAttribute("aria-busy");
  }, [busy]);
  return (
    <>
      <AriaButton
        ref={setRef}
        {...(unavailable || busy ? withoutHandlers(rest) : rest)}
        className={withLook(className, lookOf(shown, unavailable, busy, alone ? SQUARE : BASE))}
        {...(unavailable || busy ? { type: "button" as const } : {})}
        {...(unavailable ? { "aria-disabled": true as const } : {})}
        {...(explained ? { "aria-describedby": reasonId } : {})}
      >
        {busy ? withMark(children) : children}
      </AriaButton>
      {explained ? (
        <span id={reasonId} className="text-sm text-text-muted">
          {reason}
        </span>
      ) : null}
    </>
  );
}
