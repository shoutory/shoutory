import { Trans } from "@lingui/react/macro";
import type { AiLevel } from "@shoutory/core/provenance";

/** Says that AI wrote the text, wholly or in part, in words and an icon. A list says "with AI help" for any mark. */
export function AiMark({ level }: { level: AiLevel }) {
  return (
    <span
      className="inline-flex items-center gap-1 text-sm text-text-muted"
      data-testid="ai-mark"
      data-level={level}
    >
      <svg aria-hidden="true" viewBox="0 0 24 24" className="size-4 fill-none stroke-current stroke-2">
        <path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8zM19 15v6M16 18h6" />
      </svg>
      {level === "full" ? (
        <Trans id="ai.mark.full">Written by AI</Trans>
      ) : (
        <Trans id="ai.mark.some">Written with AI help</Trans>
      )}
    </span>
  );
}
