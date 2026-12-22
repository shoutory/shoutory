import { Trans, useLingui } from "@lingui/react/macro";
import { DirText } from "../../../ui/dir-text";
import { classWords } from "./class-words";
import type { Outcome } from "./webhooks-data";

/** What the one attempt did: the class, the real status code and at most a short piece of the answer. */
export function TestOutcome({ outcome }: { outcome: Outcome }) {
  const { i18n } = useLingui();
  const words = classWords(outcome.class);
  const host = outcome.location_host;
  return (
    <div className="flex flex-col gap-1 text-sm" data-testid="webhook-outcome" data-class={outcome.class}>
      <p className="font-medium">
        {i18n._(words)}
        {outcome.status === undefined ? null : (
          <>
            {" "}
            <DirText dir="ltr">{outcome.status}</DirText>
          </>
        )}
      </p>
      {host === undefined ? null : (
        <p>
          <Trans id="webhooks.test.redirect_host">
            It points to <DirText dir="ltr">{host}</DirText>.
          </Trans>
        </p>
      )}
      {outcome.excerpt === "" ? null : (
        <code dir="ltr" className="block break-all rounded-md bg-surface-muted p-3">
          {outcome.excerpt}
        </code>
      )}
    </div>
  );
}
