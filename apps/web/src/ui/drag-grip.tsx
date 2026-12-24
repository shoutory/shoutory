import { Button } from "react-aria-components";

// React Aria lets a pointer through the drag button to its row, so the grip a pointer sees is plain text and the
// button is shown only to someone who reaches it by keyboard.
export function DragGrip({ label, testId }: { label: string; testId: string }) {
  return (
    <>
      <span aria-hidden="true" className="cursor-grab select-none px-1 text-text-muted">
        ⋮⋮
      </span>
      <Button
        slot="drag"
        aria-label={label}
        data-testid={testId}
        className="sr-only focus-visible:not-sr-only focus-visible:min-h-6 focus-visible:min-w-6 focus-visible:rounded-md focus-visible:border focus-visible:border-border-control focus-visible:px-2 focus-visible:outline-2 focus-visible:outline-focus"
      >
        <span aria-hidden="true">⋮⋮</span>
      </Button>
    </>
  );
}
