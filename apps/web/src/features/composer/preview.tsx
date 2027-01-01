import { Trans, useLingui } from "@lingui/react/macro";
import { renderMentions } from "@shoutory/core/content/mentions";
import { type ReactNode, useState } from "react";
import { Button } from "../../ui/button";
import { Card } from "../../ui/card";
import { DirText } from "../../ui/dir-text";
import { LinkCard } from "../../ui/link-card";
import {
  type Doc,
  mediaOf,
  mentionSyntaxOf,
  type Provider,
  postTypesOf,
  textOf,
  type VariantDoc,
  variantKey,
} from "./composer-data";
import { useShown } from "./helpers/variables-context";
import { type Facts, thumbOf, useMediaFacts } from "./media-state";
import { PreviewMedia } from "./preview-media";

interface Shown {
  ws: string;
  doc: Doc;
  variant: VariantDoc;
  provider: Provider | undefined;
  facts: Facts;
}

function Words({ text, provider }: { text: string; provider: Provider | undefined }) {
  const written = useShown();
  return renderMentions(written(text), mentionSyntaxOf(provider))
    .split("\n")
    .map((line, at) => (
      // biome-ignore lint/suspicious/noArrayIndexKey: lines have no identity
      <p key={at} dir="auto" className="text-start wrap-anywhere">
        {line}
      </p>
    ));
}

function FollowUps({ variant, provider }: Pick<Shown, "variant" | "provider">) {
  const parts = [...variant.threadParts, variant.firstComment].filter((part) => part.trim() !== "");
  if (parts.length === 0) return null;
  return (
    <>
      {provider?.follow_ups_are_messages ? (
        <p data-testid="preview-messages" className="text-sm text-text-muted">
          <Trans id="composer.parts.messages">
            This channel sends each part as a new message, not as a reply.
          </Trans>
        </p>
      ) : null}
      {parts.map((part, at) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: parts are an ordered list without identity
        <div key={at} data-testid="preview-part" className="border-s-2 border-border ps-3">
          <Words text={part} provider={provider} />
        </div>
      ))}
    </>
  );
}

function ShownLink({ ws, doc, variant, facts }: Pick<Shown, "ws" | "doc" | "variant" | "facts">) {
  // A card goes only with a post that has no files.
  if (!variant.card || mediaOf(doc, variant).length > 0) return null;
  const image = variant.card.image;
  return <LinkCard card={variant.card} imageSrc={image && (thumbOf(facts, ws, image.media_id) ?? null)} />;
}

/** What a warning hides until the reader asks for it: nothing behind it is on the page before that. */
function PreviewCover({ warning, children }: { warning: ReactNode; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="flex flex-col items-start gap-2">
      <p dir="auto" className="text-start font-medium wrap-anywhere">
        {warning}
      </p>
      <Button data-testid="preview-cover" aria-expanded={open} onPress={() => setOpen(!open)}>
        <Trans id="composer.preview.show">Show what is behind the warning</Trans>
      </Button>
      {open ? children : null}
    </div>
  );
}

// The value of the setting the network marks for a purpose, whatever that network calls it.
const marked = (variant: VariantDoc, key: string | null | undefined) =>
  key ? variant.settings[key] : undefined;

// A written warning covers the whole post; a sensitive mark alone covers its files.
function Post(shown: Shown) {
  const { t } = useLingui();
  const { ws, doc, variant, provider, facts } = shown;
  const warning = String(marked(variant, provider?.warning_setting) ?? "");
  const files = <PreviewMedia ws={ws} media={mediaOf(doc, variant)} facts={facts} />;
  const sensitive = marked(variant, provider?.sensitive_setting) === true && mediaOf(doc, variant).length > 0;
  const body = (
    <div className="flex w-full flex-col gap-2">
      <div>
        <Words text={textOf(doc, variant)} provider={provider} />
      </div>
      {sensitive && warning === "" ? (
        <PreviewCover warning={t({ id: "composer.preview.sensitive", message: "Files marked as sensitive" })}>
          {files}
        </PreviewCover>
      ) : (
        files
      )}
      <FollowUps variant={variant} provider={provider} />
      <ShownLink ws={ws} doc={doc} variant={variant} facts={facts} />
    </div>
  );
  return warning === "" ? body : <PreviewCover warning={warning}>{body}</PreviewCover>;
}

function PreviewCard({ name, ...shown }: Shown & { name: string }) {
  const { variant, provider } = shown;
  const unavailable = provider !== undefined && !postTypesOf(provider).includes(variant.postType);
  return (
    <Card
      as="article"
      lang={variant.locale ?? undefined}
      data-testid="preview-card"
      className="flex flex-col gap-2"
    >
      <p className="text-sm text-text-muted">
        <Trans id="composer.preview.label">Approximate preview</Trans>
      </p>
      <p className="font-medium">
        <DirText>{name}</DirText>
        {variant.locale === null ? null : (
          <>
            {" "}
            <DirText dir="ltr">{variant.locale}</DirText>
          </>
        )}
      </p>
      {unavailable ? (
        <p>
          <Trans id="composer.preview.unavailable">Preview unavailable for this type</Trans>
        </p>
      ) : (
        <Post {...shown} />
      )}
    </Card>
  );
}

export function Preview({
  workspace,
  doc,
  nameOf,
  providerOf,
  tab,
}: {
  workspace: string;
  doc: Doc;
  nameOf: (channelId: string) => string;
  providerOf: (channelId: string) => Provider | undefined;
  tab: string;
}) {
  const shown = doc.variants.filter((variant) => tab === "all" || variantKey(variant) === tab);
  const used = shown.flatMap((variant) => [
    ...mediaOf(doc, variant).map((one) => one.media_id),
    ...(variant.card?.image ? [variant.card.image.media_id] : []),
  ]);
  const { facts } = useMediaFacts(workspace, [...new Set(used)]);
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
          <PreviewCard
            key={variantKey(variant)}
            name={nameOf(variant.channelId)}
            ws={workspace}
            doc={doc}
            variant={variant}
            provider={providerOf(variant.channelId)}
            facts={facts}
          />
        ))
      )}
    </aside>
  );
}
