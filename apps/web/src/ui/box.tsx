import { createContext, useContext } from "react";

export const OPEN =
  "border-border-control bg-surface group-data-selected:bg-primary group-data-selected:text-on-primary";
const LOCKED =
  "border-border bg-border group-data-selected:border-text-muted group-data-selected:bg-text-muted group-data-selected:text-surface";

/** Set around checkboxes that cannot be changed, so their boxes are drawn muted. */
export const BoxLocked = createContext(false);

export function Box() {
  const locked = useContext(BoxLocked);
  return (
    <span
      aria-hidden="true"
      data-locked={locked || undefined}
      className={`flex size-5 shrink-0 items-center justify-center rounded-sm border-2 text-sm group-data-focus-visible:outline-2 group-data-focus-visible:outline-offset-2 group-data-focus-visible:outline-focus ${locked ? LOCKED : OPEN}`}
    >
      {/* Drawn, not typed, so the label's text stays the checkbox's words. */}
      <svg
        aria-hidden="true"
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="2.5"
        className="hidden size-3.5 group-data-selected:block"
      >
        <path d="M3 8.5 6.5 12 13 4.5" />
      </svg>
      <span className="hidden h-0.5 w-2.5 bg-current group-data-indeterminate:block" />
    </span>
  );
}
