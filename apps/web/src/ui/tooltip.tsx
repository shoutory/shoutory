import type { ReactNode } from "react";
import { Tooltip, TooltipTrigger } from "react-aria-components";

/** The name of a control that shows an icon alone, said beside it under the pointer or the keyboard. */
export function Named({ name, children }: { name: string; children: ReactNode }) {
  return (
    <TooltipTrigger delay={400}>
      {children}
      <Tooltip className="rounded-sm border border-border-control bg-surface px-3 py-1 text-sm text-text shadow-lg">
        {name}
      </Tooltip>
    </TooltipTrigger>
  );
}
