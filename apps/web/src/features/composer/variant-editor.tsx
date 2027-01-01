import { Trans, useLingui } from "@lingui/react/macro";
import type { TextDefaults } from "@shoutory/core/content/defaults";
import { type ReactNode, useContext, useId, useState } from "react";
import { Tab, TabList, TabPanel, Tabs } from "react-aria-components";
import { Link } from "react-router";
import { Banner } from "../../ui/banner";
import { Button } from "../../ui/button";
import { DirText } from "../../ui/dir-text";
import { Select } from "../../ui/select";
import { Switch } from "../../ui/switch";
import { TextArea } from "../../ui/text-area";
import { AssistantButton } from "./assistant/assistant";
import { BaseMark, VariantMark } from "./assistant/mark";
import { CardEditor } from "./card-editor";
import type { LayerOf } from "./channel-layer";
import { ChannelSettings } from "./channel-settings";
import {
  countersOf,
  type Doc,
  hasRecord,
  type Issue,
  isEditing,
  isOutForGood,
  isSending,
  isStuck,
  mediaOf,
  type PostType,
  type Provider,
  postTypesOf,
  type Target,
  textOf,
  type VariantDoc,
  variantKey,
  withShared,
  withVariant,
} from "./composer-data";
import { CounterLine, useIssueWords } from "./counters";
import { EditLocked } from "./edit-lock";
import { useShown } from "./helpers/variables-context";
import { MediaSection } from "./media-picker";
import { FirstComment, PartsBuilder } from "./parts-builder";
import { UploaderAbove } from "./uploads";
import { AddLanguage, RemoveLanguage, VariantLanguage } from "./variant-language";

export interface Channels {
  nameOf: (channelId: string) => string;
  providerOf: (channelId: string) => Provider | undefined;
  /** False for a channel that needs reconnecting. */
  okOf: (channelId: string) => boolean;
  /** True for a channel someone turned off: a post for it can be scheduled, and is held. */
  offOf: (channelId: string) => boolean;
  layerOf: LayerOf;
}

export interface EditorProps {
  doc: Doc;
  onDoc: (doc: Doc) => void;
  channels: Channels;
  tab: string;
  onTab: (tab: string) => void;
  /** Answers of the server to a schedule or publish attempt, shown under the field they name. */
  refused: readonly Issue[];
  readOnly: boolean;
  onBlur: () => void;
  workspace: string;
  /** What the server holds for each target, which says whether a variant has a posting record. */
  targets: readonly Target[];
  /** When the newest save was made, so an Undo lasts only until the next one. */
  savedAt: number;
  /** The server refused to change the language of a variant that has a posting record. */
  localeRefused: boolean;
  /** Takes the variant of this key out of the post; the editor keeps the Undo. */
  onRemoveLanguage: (key: string) => void;
  /** A change made on the newest document, for work that ends later (an upload). */
  onUpdate: (change: (doc: Doc) => Doc) => void;
}

function usePostTypeWords(): Record<string, string> {
  const { t } = useLingui();
  return {
    text: t({ id: "composer.type.text", message: "Text" }),
    image: t({ id: "composer.type.image", message: "One image" }),
    multi_image: t({ id: "composer.type.multi_image", message: "Several images" }),
    video: t({ id: "composer.type.video", message: "Video" }),
  };
}

const inlineText = (
  issues: readonly Issue[],
  key: string,
  words: ReturnType<typeof useIssueWords>,
  name: (id: string) => string,
) =>
  issues
    .filter((issue) => issue.key === key)
    .map((issue) => words(issue, name(issue.channelId)))
    .join(" ");

function BaseTab(props: EditorProps) {
  const { doc, onDoc, channels, refused, readOnly, onBlur } = props;
  const { t } = useLingui();
  const words = useIssueWords();
  const shared = doc.variants.filter((variant) => variant.override === null);
  const error = inlineText(
    refused.filter((issue) => shared.some((variant) => variantKey(variant) === issue.variant)),
    "text",
    words,
    channels.nameOf,
  );
  return (
    <div className="flex flex-col gap-3">
      <TextArea
        label={t({ id: "composer.base.label", message: "Post text" })}
        testId="composer-base"
        field="text:all"
        value={doc.base}
        onChange={(base) => onDoc({ ...doc, base })}
        onBlur={onBlur}
        isReadOnly={readOnly}
        rows={6}
        aria-describedby={shared
          .filter((variant) => channels.providerOf(variant.channelId))
          .map((variant) => `counter-${variantKey(variant)}`)
          .join(" ")}
        {...(error === "" ? {} : { errorMessage: error })}
      />
      <AssistantButton box={{ kind: "base" }} text={doc.base} readOnly={readOnly} />
      <BaseMark doc={doc} onDoc={onDoc} readOnly={readOnly} />
      <div className="flex flex-col gap-1 text-sm text-text-muted">
        {doc.variants.map((variant) => {
          const provider = channels.providerOf(variant.channelId);
          return (
            <div key={variantKey(variant)} className="flex flex-wrap gap-x-3">
              <DirText>{channels.nameOf(variant.channelId)}</DirText>
              {variant.locale === null ? null : <DirText dir="ltr">{variant.locale}</DirText>}
              {provider ? (
                <TextCounter
                  testId={`counter-${variantKey(variant)}`}
                  provider={provider}
                  doc={doc}
                  variant={variant}
                />
              ) : null}
            </div>
          );
        })}
      </div>
      <MediaSection
        workspace={props.workspace}
        doc={doc}
        onUpdate={props.onUpdate}
        tab="all"
        channels={channels}
        readOnly={readOnly}
      />
    </div>
  );
}

// The counters of a text as it will be sent: the values of its variables written in.
function TextCounter(props: { testId: string; provider: Provider; doc: Doc; variant: VariantDoc }) {
  const shown = useShown();
  const { testId, provider, doc, variant } = props;
  const sent = { captioned: mediaOf(doc, variant).length > 0, settings: variant.settings };
  return <CounterLine testId={testId} counters={countersOf(provider, shown(textOf(doc, variant)), sent)} />;
}

// The language of the variant and the way to add another one; the language is fixed once the variant has a record.
function LanguageRow({ variant, props }: { variant: VariantDoc; props: EditorProps }) {
  const { doc, onDoc, onTab, readOnly } = props;
  const key = variantKey(variant);
  const target = props.targets.find(
    (one) => variantKey({ channelId: one.channel_id, locale: one.locale }) === key,
  );
  const fixedId = useId();
  const fixed = isEditing(props.targets) ? fixedId : null;
  const language = { variant, doc, onDoc, onTab, readOnly, fixed };
  return (
    <>
      {fixed === null ? null : (
        <p id={fixed} className="text-sm text-text-muted" data-testid="languages-fixed">
          <Trans id="composer.language.live">
            Languages cannot be added, removed or changed, because this post is already live.
          </Trans>
        </p>
      )}
      <VariantLanguage
        {...language}
        locked={target !== undefined && hasRecord(target)}
        refused={props.localeRefused}
      />
      <AddLanguage {...language} />
      <RemoveLanguage
        variant={variant}
        doc={doc}
        target={target}
        readOnly={readOnly}
        fixed={fixed}
        onRemove={() => props.onRemoveLanguage(key)}
      />
    </>
  );
}

function PostTypeSelect({
  variant,
  provider,
  props,
}: {
  variant: VariantDoc;
  provider: Provider | undefined;
  props: EditorProps;
}) {
  const { t } = useLingui();
  const typeWords = usePostTypeWords();
  const published = useContext(EditLocked);
  const { doc, onDoc, readOnly } = props;
  const types = provider ? postTypesOf(provider) : [];
  return (
    <Select
      label={t({ id: "composer.variant.post_type", message: "Post type" })}
      testId="variant-post-type"
      value={variant.postType}
      options={types.map((type) => ({ value: type, label: typeWords[type] ?? type }))}
      onChange={(postType) =>
        onDoc(withVariant(doc, variantKey(variant), { postType: postType as PostType }))
      }
      unavailable={readOnly || published}
    />
  );
}

// Why a channel that has the post is shown and not changed. A change that waits for a decision is settled on the post.
function OutNote({ sending, stuck }: { sending: boolean; stuck: boolean }) {
  return (
    <p className="text-sm text-text-muted" data-testid="channel-out">
      {stuck ? (
        <Trans id="composer.out.decide">
          The last change to this channel needs a decision.{" "}
          <Link to=".." relative="path" className="link-alone">
            Settle it on the post
          </Link>
          .
        </Trans>
      ) : sending ? (
        <Trans id="composer.out.sending">
          A change is being sent to this channel. You can edit it again when that ends.
        </Trans>
      ) : (
        <Trans id="composer.out.fixed">
          This channel has the post, and it cannot be changed from here. Duplicate the post to write a new
          one.
        </Trans>
      )}
    </p>
  );
}

// What a published post cannot take is open on a channel that does not have the post yet.
function OwnLocks({
  variant,
  targets,
  children,
}: {
  variant: VariantDoc;
  targets: EditorProps["targets"];
  children: ReactNode;
}) {
  const editing = useContext(EditLocked);
  const target = targets.find(
    (one) => variantKey({ channelId: one.channel_id, locale: one.locale }) === variantKey(variant),
  );
  return <EditLocked value={editing && target?.published_at !== null}>{children}</EditLocked>;
}

function ChannelTab({ variant, props: shown }: { variant: VariantDoc; props: EditorProps }) {
  const { t } = useLingui();
  const words = useIssueWords();
  const target = shown.targets.find(
    (one) => variantKey({ channelId: one.channel_id, locale: one.locale }) === variantKey(variant),
  );
  const out = target !== undefined && isOutForGood(target);
  const props = out ? { ...shown, readOnly: true } : shown;
  const { doc, onDoc, channels, readOnly, onBlur, refused } = props;
  const provider = channels.providerOf(variant.channelId);
  const overridden = variant.override !== null;
  const error = inlineText(
    refused.filter((issue) => issue.variant === variantKey(variant)),
    "text",
    words,
    channels.nameOf,
  );
  return (
    <div className="flex flex-col gap-3" lang={variant.locale ?? undefined}>
      {/* The language has its own lock, by the posting record, which says why. */}
      <LanguageRow variant={variant} props={shown} />
      {out ? (
        <OutNote sending={isSending(target)} stuck={isStuck(target)} />
      ) : (
        <p data-testid="variant-badge" data-overridden={overridden}>
          {overridden ? (
            <Trans id="composer.variant.overridden">Overridden</Trans>
          ) : (
            <Trans id="composer.variant.same">Same as base</Trans>
          )}
        </p>
      )}
      <TextArea
        label={t({ id: "composer.variant.label", message: "Text for this channel" })}
        testId="composer-variant-text"
        field={`text:${variantKey(variant)}`}
        value={textOf(doc, variant)}
        onChange={(override) => onDoc(withVariant(doc, variantKey(variant), { override }))}
        onBlur={onBlur}
        isReadOnly={readOnly}
        {...(provider ? { "aria-describedby": "variant-counter" } : {})}
        {...(error === "" ? {} : { errorMessage: error })}
      />
      {provider ? (
        <TextCounter testId="variant-counter" provider={provider} doc={doc} variant={variant} />
      ) : null}
      <AssistantButton
        box={{ kind: "channel", key: variantKey(variant) }}
        text={textOf(doc, variant)}
        readOnly={readOnly}
      />
      <VariantMark variant={variant} doc={doc} onDoc={onDoc} readOnly={readOnly} />
      {overridden ? null : <LayerSwitch variant={variant} props={props} />}
      {overridden && !readOnly ? (
        <div>
          <Button data-testid="variant-reset" onPress={() => onDoc(withShared(doc, variantKey(variant)))}>
            <Trans id="composer.variant.reset">Reset to base</Trans>
          </Button>
        </div>
      ) : null}
      <PostTypeSelect variant={variant} provider={provider} props={props} />
      <MediaSection
        workspace={props.workspace}
        doc={doc}
        onUpdate={props.onUpdate}
        tab={variantKey(variant)}
        channels={channels}
        readOnly={readOnly}
      />
      {provider ? <FollowUps variant={variant} provider={provider} props={props} /> : null}
    </div>
  );
}

// Whether the shared text goes out with this channel's signature and UTM values.
// The switch names only what the channel has.
function LayerLabel({ layer }: { layer: TextDefaults }) {
  if (!layer.utm) return <Trans id="composer.variant.layer.signature">Add this channel's signature</Trans>;
  if (!layer.signature) return <Trans id="composer.variant.layer.utm">Add this channel's UTM</Trans>;
  return <Trans id="composer.variant.layer">Add this channel's signature and UTM</Trans>;
}

function LayerSwitch({ variant, props }: { variant: VariantDoc; props: EditorProps }) {
  const { doc, onDoc, channels, readOnly } = props;
  const layer = channels.layerOf(variant.channelId);
  if (!layer) return null;
  return (
    <div data-testid="variant-layer">
      <Switch
        label={<LayerLabel layer={layer} />}
        isSelected={variant.layer !== undefined}
        unavailable={readOnly}
        onChange={(on) => onDoc(withVariant(doc, variantKey(variant), { layer: on ? layer : undefined }))}
      />
    </div>
  );
}

// The thread builder and the first comment, offered only where the network can do them.
function FollowUps({
  variant,
  provider,
  props,
}: {
  variant: VariantDoc;
  provider: Provider;
  props: EditorProps;
}) {
  const { doc, onDoc, readOnly, onBlur } = props;
  const shared = {
    variant,
    provider,
    readOnly,
    onBlur,
    onChange: (change: Partial<VariantDoc>) => onDoc(withVariant(doc, variantKey(variant), change)),
  };
  return (
    <>
      <ChannelSettings {...shared} onChange={(settings) => shared.onChange({ settings })} />
      {provider.capabilities.includes("thread") ? <PartsBuilder {...shared} /> : null}
      {provider.follow_up_roles.includes("first_comment") ? <FirstComment {...shared} /> : null}
      {provider.capabilities.includes("link_card") ? <VariantCard variant={variant} props={props} /> : null}
    </>
  );
}

// The card arrives after a read, so it is written into the newest document, not the one the read was asked from.
function VariantCard({ variant, props }: { variant: VariantDoc; props: EditorProps }) {
  const { doc, workspace, readOnly, onUpdate } = props;
  const published = useContext(EditLocked);
  return (
    <CardEditor
      workspace={workspace}
      text={textOf(doc, variant)}
      card={variant.card}
      hasFiles={mediaOf(doc, variant).length > 0}
      readOnly={readOnly || published}
      onCard={(card) => onUpdate((now) => withVariant(now, variantKey(variant), { card }))}
    />
  );
}

// A panel keeps its place when its variant changes language: it is the nth variant of its channel, whatever the language.
const panelKey = (doc: Doc, at: number) => {
  const channel = doc.variants[at]?.channelId;
  return `${channel}#${doc.variants.slice(0, at).filter((one) => one.channelId === channel).length}`;
};

export function VariantEditor(shown: Omit<EditorProps, "onRemoveLanguage">) {
  const { t } = useLingui();
  const { doc, channels, tab, onTab, onDoc } = shown;
  const [undo, setUndo] = useState<{ doc: Doc; at: number } | null>(null);
  const props: EditorProps = {
    ...shown,
    onRemoveLanguage: (key) => {
      setUndo({ doc, at: shown.savedAt });
      onDoc({ ...doc, variants: doc.variants.filter((one) => variantKey(one) !== key) });
      onTab("all");
    },
  };
  return (
    <>
      {undo !== null && undo.at === shown.savedAt ? (
        <Banner tone="info">
          <div className="flex flex-wrap items-center gap-3">
            <Trans id="composer.language.removed">The language was removed from the post.</Trans>
            <Button
              data-testid="variant-remove-undo"
              onPress={() => {
                onDoc(undo.doc);
                setUndo(null);
              }}
            >
              <Trans id="composer.language.undo">Undo</Trans>
            </Button>
          </div>
        </Banner>
      ) : null}
      <UploaderAbove workspace={shown.workspace}>
        <Tabs
          selectedKey={tab}
          onSelectionChange={(key) => onTab(String(key))}
          className="flex flex-col gap-4"
        >
          <TabList
            aria-label={t({ id: "composer.tabs.label", message: "Text and files by channel" })}
            className="flex flex-wrap gap-2"
          >
            <Tab
              id="all"
              data-testid="tab-all"
              className="min-h-10 pointer-coarse:min-h-11 cursor-default rounded-md border border-border px-4 py-2 outline-offset-2 data-[selected]:bg-highlight data-[focus-visible]:outline-2 data-[focus-visible]:outline-focus"
            >
              <Trans id="composer.tabs.all">All channels</Trans>
            </Tab>
            {doc.variants.map((variant) => (
              <Tab
                key={variantKey(variant)}
                id={variantKey(variant)}
                data-testid="tab-channel"
                className="min-h-10 pointer-coarse:min-h-11 cursor-default rounded-md border border-border px-4 py-2 outline-offset-2 data-[selected]:bg-highlight data-[focus-visible]:outline-2 data-[focus-visible]:outline-focus"
              >
                <DirText>{channels.nameOf(variant.channelId)}</DirText>
                {variant.locale === null ? null : (
                  <>
                    {" "}
                    <DirText dir="ltr">{variant.locale}</DirText>
                  </>
                )}
              </Tab>
            ))}
          </TabList>
          <TabPanel id="all">
            <BaseTab {...props} />
          </TabPanel>
          {doc.variants.map((variant, at) => (
            <TabPanel key={panelKey(doc, at)} id={variantKey(variant)}>
              <OwnLocks variant={variant} targets={props.targets}>
                <ChannelTab variant={variant} props={props} />
              </OwnLocks>
            </TabPanel>
          ))}
        </Tabs>
      </UploaderAbove>
    </>
  );
}
