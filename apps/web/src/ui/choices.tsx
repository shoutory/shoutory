import type { ReactNode } from "react";
import { Label, Radio, RadioGroup } from "react-aria-components";
import { OPEN } from "./box";

// Forced colours drop the fill, so a held ring is dashed there.
const HELD =
  "border-border-control bg-border forced-colors:border-dashed group-data-selected:border-text-muted group-data-selected:bg-text-muted group-data-selected:text-surface";

function Mark({ held }: { held: boolean }) {
  return (
    <span
      aria-hidden="true"
      className={`flex size-5 shrink-0 items-center justify-center rounded-full border-2 group-data-focus-visible:outline-2 group-data-focus-visible:outline-offset-2 group-data-focus-visible:outline-focus ${held ? HELD : OPEN}`}
    >
      {/* A shape in the text colour: it shows without the fill's colour, in forced colours too. */}
      <svg
        aria-hidden="true"
        viewBox="0 0 16 16"
        fill="currentColor"
        className="hidden size-3.5 group-data-selected:block"
      >
        <circle cx="8" cy="8" r="5" />
      </svg>
    </span>
  );
}

export function Choice({ value, children, testId }: { value: string; children: ReactNode; testId?: string }) {
  return (
    <Radio
      value={value}
      className="group flex min-h-6 pointer-coarse:min-h-11 items-center gap-3 outline-none"
      {...(testId ? { "data-testid": testId } : {})}
    >
      {({ isReadOnly }) => (
        <>
          <Mark held={isReadOnly} />
          {children}
        </>
      )}
    </Radio>
  );
}

export function Choices({
  label,
  value,
  onChange,
  held = false,
  children,
}: {
  label: ReactNode;
  value: string;
  onChange: (value: string) => void;
  /** The choice cannot change now: it stays focusable and says so, as a held button does. */
  held?: boolean;
  children: ReactNode;
}) {
  return (
    <RadioGroup value={value} onChange={onChange} isReadOnly={held} className="flex flex-col gap-2">
      <Label className="text-sm font-medium">{label}</Label>
      {children}
    </RadioGroup>
  );
}
