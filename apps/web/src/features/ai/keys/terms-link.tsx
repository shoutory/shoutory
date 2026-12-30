import { Trans } from "@lingui/react/macro";
import { isolate } from "../../../ui/dir-text";
import type { ProviderChoice } from "./keys-data";

export function TermsLink({ choice }: { choice: ProviderChoice }) {
  if (choice.terms === undefined) return null;
  const name = isolate(choice.name);
  return (
    <a
      href={choice.terms}
      target="_blank"
      rel="noopener noreferrer"
      className="inline-flex min-h-6 pointer-coarse:min-h-11 items-center self-start text-sm text-link underline"
    >
      <Trans id="ai.keys.terms">{name} data terms</Trans>
    </a>
  );
}
