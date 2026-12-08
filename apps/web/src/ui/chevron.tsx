/** A previous or next arrow that points the right way in both text directions. */
export function Chevron({ dir }: { dir: "previous" | "next" }) {
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true" className="rtl:-scale-x-100">
      <path
        d={dir === "previous" ? "M8 2L4 6l4 4" : "M4 2l4 4-4 4"}
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
      />
    </svg>
  );
}
