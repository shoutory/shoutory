import { type ReactNode, useEffect, useRef } from "react";

/**
 * A side sheet where the composer has two columns, a bottom sheet below that, standing on the phone's navigation bar.
 * It is not modal: the post behind it stays readable and editable while a request runs. Escape inside it closes it.
 */
export function Frame({ onClose, children }: { onClose: () => void; children: ReactNode }) {
  const sheet = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const node = sheet.current;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) close.current();
    };
    node?.addEventListener("keydown", onKey);
    return () => node?.removeEventListener("keydown", onKey);
  }, []);
  return (
    <div
      ref={sheet}
      data-testid="ai-panel"
      data-ai-sheet=""
      className="fixed inset-x-0 bottom-0 z-30 flex max-h-[60dvh] max-md:bottom-(--bottom-bar) max-md:max-h-[calc(60dvh-var(--bottom-bar))] flex-col rounded-t-lg border border-border bg-surface shadow-lg lg:inset-y-0 lg:start-auto lg:max-h-none lg:w-96 lg:rounded-t-none lg:rounded-s-lg"
    >
      {children}
    </div>
  );
}
