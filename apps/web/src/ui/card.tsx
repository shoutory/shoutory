import type { HTMLAttributes } from "react";

/** A surface around one thing. Its width is bounded, so that short content does not run across a wide screen. */
export function Card({ className = "", ...rest }: HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={`w-full max-w-2xl rounded-md border border-border bg-surface p-4 ${className}`}
      {...rest}
    />
  );
}
