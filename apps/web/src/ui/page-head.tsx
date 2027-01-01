import { createContext, type HTMLAttributes, type ReactNode, type Ref, useContext, useState } from "react";
import { createPortal } from "react-dom";

const Slot = createContext<HTMLElement | null>(null);

/**
 * The place at the top of a page where its title goes, above what stays from one page to the next, such as a section's
 * tabs. The page is drawn once the place is there, so a page that focuses its title finds it.
 */
export function TitleSlot({ children }: { children: ReactNode }) {
  const [slot, setSlot] = useState<HTMLDivElement | null>(null);
  return (
    <Slot value={slot}>
      <div ref={setSlot} className="empty:hidden" />
      {slot === null ? null : children}
    </Slot>
  );
}

interface Props extends Omit<HTMLAttributes<HTMLHeadingElement>, "title"> {
  readonly title: ReactNode;
  /** The page's main action, at the end of the title's row. */
  readonly action?: ReactNode;
  readonly ref?: Ref<HTMLHeadingElement> | undefined;
}

/** A page's title and its main action in one row. Inside a `TitleSlot` they stand in that place. */
export function PageHead({ title, action, className = "", ...heading }: Props) {
  const slot = useContext(Slot);
  const ring = heading.tabIndex === -1 ? "outline-none" : "";
  const head = (
    <div className="flex min-h-10 flex-wrap items-center justify-between gap-3">
      <h1 {...heading} className={`font-heading text-2xl ${ring} ${className}`}>
        {title}
      </h1>
      {action}
    </div>
  );
  return slot ? createPortal(head, slot) : head;
}
