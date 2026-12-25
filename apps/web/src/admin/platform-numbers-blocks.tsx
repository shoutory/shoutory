import { type ReactNode, useId } from "react";

/** One block of the page: its heading and what stands under it. */
export function Block({ name, title, children }: { name: string; title: ReactNode; children: ReactNode }) {
  const heading = useId();
  return (
    <section
      data-testid={`numbers-${name}`}
      aria-labelledby={heading}
      className="flex min-w-0 flex-col gap-3"
    >
      <h2 id={heading} className="font-heading text-xl">
        {title}
      </h2>
      {children}
    </section>
  );
}
