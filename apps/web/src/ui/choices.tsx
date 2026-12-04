import type { ReactNode } from "react";
import { Label, Radio, RadioGroup } from "react-aria-components";

export function Choice({ value, children, testId }: { value: string; children: ReactNode; testId?: string }) {
  return (
    <Radio
      value={value}
      className="flex min-h-6 pointer-coarse:min-h-11 items-center gap-3"
      {...(testId ? { "data-testid": testId } : {})}
    >
      {children}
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
