import { type ReactNode, useEffect, useRef } from "react";
import { Switch as AriaSwitch } from "react-aria-components";

export function Switch({
  label,
  isSelected,
  onChange,
  busy = false,
  busyText,
  unavailable = false,
  describedBy,
}: {
  label: ReactNode;
  isSelected: boolean;
  onChange: (isSelected: boolean) => void;
  busy?: boolean;
  busyText?: ReactNode;
  /** The switch cannot be changed now: it stays focusable, and `describedBy` names the text that says why. */
  unavailable?: boolean;
  describedBy?: string;
}) {
  const input = useRef<HTMLInputElement>(null);
  // React Aria does not pass `aria-busy`, `aria-disabled` or a described-by list on, so they are set on the control's own element.
  useEffect(() => {
    if (busy) input.current?.setAttribute("aria-busy", "true");
    else input.current?.removeAttribute("aria-busy");
  }, [busy]);
  useEffect(() => {
    if (unavailable) input.current?.setAttribute("aria-disabled", "true");
    else input.current?.removeAttribute("aria-disabled");
  }, [unavailable]);
  useEffect(() => {
    const control = input.current;
    if (!describedBy || !control) return;
    control.setAttribute("aria-describedby", describedBy);
    return () => control.removeAttribute("aria-describedby");
  }, [describedBy]);
  return (
    <>
      <AriaSwitch
        inputRef={input}
        isSelected={isSelected}
        onChange={(next) => {
          if (!busy && !unavailable) onChange(next);
        }}
        className="group flex min-h-6 pointer-coarse:min-h-11 items-center gap-3 outline-none"
      >
        <span className="flex h-6 w-11 shrink-0 items-center justify-start rounded-full border border-border-control bg-surface-2 p-0.5 group-data-[selected]:justify-end group-data-[selected]:bg-primary group-data-[focus-visible]:outline-2 group-data-[focus-visible]:outline-offset-2 group-data-[focus-visible]:outline-focus group-has-[input[aria-disabled=true]]:cursor-not-allowed group-has-[input[aria-disabled=true]]:opacity-60">
          <span className="size-4 rounded-full bg-text" />
        </span>
        {label}
      </AriaSwitch>
      <span role="status" className="text-sm text-text-muted">
        {busy ? busyText : null}
      </span>
    </>
  );
}
