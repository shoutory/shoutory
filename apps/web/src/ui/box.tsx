export function Box() {
  return (
    <span
      aria-hidden="true"
      className="flex size-5 shrink-0 items-center justify-center rounded-sm border-2 border-border-control bg-surface text-sm group-data-selected:bg-primary group-data-selected:text-on-primary group-data-focus-visible:outline-2 group-data-focus-visible:outline-offset-2 group-data-focus-visible:outline-focus"
    >
      <span className="hidden group-data-selected:inline group-data-indeterminate:inline">-</span>
    </span>
  );
}
