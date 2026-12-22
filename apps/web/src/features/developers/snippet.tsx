import { Trans } from "@lingui/react/macro";
import { useState } from "react";
import { Button } from "../../ui/button";
import { SrName } from "../../ui/dir-text";

/** Text to paste elsewhere: left to right in a named block the keyboard can reach, with a button that copies it. */
export function Snippet({ name, code, testId }: { name: string; code: string; testId: string }) {
  const [copy, setCopy] = useState<"idle" | "done" | "failed">("idle");
  const copyCode = async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopy("done");
    } catch {
      // A browser may refuse the clipboard; the text stays on screen to be selected by hand.
      setCopy("failed");
    }
  };
  return (
    <div className="flex min-w-0 flex-col items-start gap-2">
      <section
        aria-label={name}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrolling region has to take the keyboard to be scrolled
        tabIndex={0}
        className="max-w-full overflow-x-auto rounded-md bg-surface-muted p-3 outline-offset-2 focus-visible:outline-2 focus-visible:outline-focus"
      >
        {/* Long addresses wrap, so nothing sticks out on a phone; the button still copies the text as written. */}
        <pre dir="ltr" data-testid={testId} className="text-sm whitespace-pre-wrap wrap-anywhere">
          <code>{code}</code>
        </pre>
      </section>
      <div className="flex flex-wrap items-center gap-3">
        <Button data-testid={`${testId}-copy`} onPress={() => void copyCode()}>
          <Trans id="developers.copy">Copy</Trans>
          <SrName>{name}</SrName>
        </Button>
        <span role="status" className="text-sm" data-testid={`${testId}-state`}>
          {copy === "done" ? <Trans id="developers.copied">Copied</Trans> : null}
          {copy === "failed" ? (
            <Trans id="developers.copy_failed">It could not be copied. Select the text instead.</Trans>
          ) : null}
        </span>
      </div>
    </div>
  );
}
