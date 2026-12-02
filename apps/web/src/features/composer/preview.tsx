import { Trans } from "@lingui/react/macro";
import { renderMentions } from "@shoutory/core/content/mentions";
import { DirText } from "../../ui/dir-text";
import { type Doc, mentionSyntaxOf, type Provider, textOf, variantKey } from "./composer-data";
import { useShown } from "./helpers/variables-context";

export function Preview({
  doc,
  nameOf,
  providerOf,
  tab,
}: {
  doc: Doc;
  nameOf: (channelId: string) => string;
  providerOf: (channelId: string) => Provider | undefined;
  tab: string;
}) {
  const shown = doc.variants.filter((variant) => tab === "all" || variantKey(variant) === tab);
  const written = useShown();
  return (
    <aside aria-labelledby="composer-preview" className="flex flex-col gap-3">
      <h2 id="composer-preview" className="font-heading text-xl">
        <Trans id="composer.preview.title">Preview</Trans>
      </h2>
      {shown.length === 0 ? (
        <p>
          <Trans id="composer.preview.empty">Select a channel to see a preview.</Trans>
        </p>
      ) : (
        shown.map((variant) => (
          <article
            key={variantKey(variant)}
            lang={variant.locale ?? undefined}
            data-testid="preview-card"
            className="flex flex-col gap-2 rounded-md border border-border bg-surface p-4"
          >
            <p className="text-sm text-text-muted">
              <Trans id="composer.preview.label">Approximate preview</Trans>
            </p>
            <p className="font-medium">
              <DirText>{nameOf(variant.channelId)}</DirText>
              {variant.locale === null ? null : (
                <>
                  {" "}
                  <DirText dir="ltr">{variant.locale}</DirText>
                </>
              )}
            </p>
            {renderMentions(written(textOf(doc, variant)), mentionSyntaxOf(providerOf(variant.channelId)))
              .split("\n")
              .map((line, at) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: lines have no identity
                <p key={at} dir="auto" className="text-start wrap-anywhere">
                  {line}
                </p>
              ))}
          </article>
        ))
      )}
    </aside>
  );
}
