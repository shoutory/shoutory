import { plural } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import type { AiPurpose } from "@shoutory/core/ai";
import { AI_INPUT_LIMITS } from "@shoutory/core/ai";
import { type ReactNode, useEffect, useRef } from "react";
import { Dialog as AriaDialog, Heading } from "react-aria-components";
import { refusalText } from "../../../i18n/reason-words";
import { useNeedsServer } from "../../../shell/offline-banner";
import { Button } from "../../../ui/button";
import { DirText, isolate } from "../../../ui/dir-text";
import { ErrorPanel } from "../../../ui/error-panel";
import { LoadingStatus } from "../../../ui/loading-status";
import { dollarsOf } from "../../ai/usage/usage-data";
import { useMoney, useProviderName } from "../../ai/usage/words";
import { type Doc, variantKey } from "../composer-data";
import { useShown } from "../helpers/variables-context";
import type { Channels } from "../variant-editor";
import { type Box, boxText, channelsOf, takers } from "./boxes";
import { Frame } from "./frame";
import { Managers } from "./managers";
import { Suggestion } from "./suggestion";
import { fittable, overOn, statesLength, strictest, type Target, targetsAt, targetsOf } from "./targets";
import { type Priced, useEstimate } from "./use-estimate";
import { type Item, isBusy, type Session, useWriting, type Writing } from "./use-writing";
import { type Asked, asShown, type Estimate, type Wanted } from "./writing-api";

export interface PanelProps {
  workspace: string;
  doc: Doc;
  onUpdate: (change: (now: Doc) => Doc) => void;
  channels: Channels;
  /** The text the panel is open on; null while it is closed. It stays mounted, so nothing asked is lost. */
  box: Box | null;
  onClose: () => void;
}

// The text a request may carry is bounded by the route; over it the estimate is not even asked.
const MOST_TEXT = AI_INPUT_LIMITS.body * 2;

/** The box the panel stands on, and what it reads now. */
interface Open {
  box: Box;
  id: string;
  text: string;
  targets: readonly Target[];
}

function openOf({ box, doc, channels }: PanelProps, idOf: (box: Box) => string): Open | null {
  if (box === null) return null;
  const text = boxText(doc, box);
  if (text === undefined) return null;
  return { box, id: idOf(box), text, targets: targetsOf(doc, box, channels) };
}

const wantedOf = (open: Open | null, doc: Doc): Wanted | null =>
  !open || open.text.trim() === "" || open.text.length > MOST_TEXT
    ? null
    : { text: open.text, channel_ids: channelsOf(doc, open.box) };

interface Action {
  key: string;
  action: AiPurpose;
  language?: "ar" | "en";
  label: ReactNode;
}

const ACTIONS: readonly Action[] = [
  { key: "rewrite", action: "rewrite", label: <Trans id="ai.write.rewrite">Rewrite</Trans> },
  { key: "formal", action: "formal", label: <Trans id="ai.write.formal">More formal</Trans> },
  { key: "casual", action: "casual", label: <Trans id="ai.write.casual">More casual</Trans> },
  { key: "shorten", action: "shorten", label: <Trans id="ai.write.shorten">Shorten to fit</Trans> },
  {
    key: "to_arabic",
    action: "translate",
    language: "ar",
    label: <Trans id="ai.write.to_arabic">Translate to Arabic</Trans>,
  },
  {
    key: "to_english",
    action: "translate",
    language: "en",
    label: <Trans id="ai.write.to_english">Translate to English</Trans>,
  },
  { key: "adapt", action: "adapt", label: <Trans id="ai.write.adapt">Fit each channel</Trans> },
];

const askedOf = (open: Open, doc: Doc, one: Action): Asked => ({
  action: one.action,
  text: open.text,
  ...(one.language ? { language: one.language } : {}),
  channel_ids: channelsOf(doc, open.box),
});

// What "Shorten to fit" says before it is pressed, and why it cannot be.
function useShortening(open: Open, shown: (text: string) => string) {
  const { t } = useLingui();
  const fits = open.targets.every((one) => overOn(one, open.text, shown) === 0);
  const room = fits ? undefined : strictest(open.targets, open.text);
  if (!room) {
    const reason = t({ id: "ai.write.fits", message: "The text already fits every selected channel." });
    return { line: null, unavailable: { "aria-disabled": true as const, reason } };
  }
  const { count } = room;
  const name = isolate(room.name);
  const line = t({
    id: "ai.write.shorten_to",
    message: `To ${plural(count, { one: "# character", other: "# characters" })}, for ${name}`,
  });
  return { line, unavailable: {} };
}

// What "Fit each channel" can cost, for all the channels it would ask for.
function FittedCost({ credits, count }: { credits: number; count: number }) {
  const { t } = useLingui();
  const money = useMoney();
  const cost = money(dollarsOf(credits * count));
  return (
    <p data-testid="ai-cost-channels" className="text-sm text-text-muted">
      {t({
        id: "ai.write.cost_channels",
        message: `Up to ${cost} for ${plural(count, { one: "# channel", other: "# channels" })}`,
      })}
    </p>
  );
}

// The figure a request of this kind names: a fitted post has its own.
function costOf(figures: Estimate, fitted: boolean): number | undefined {
  const credits = fitted ? figures.fitted : figures.each;
  return credits === null ? undefined : asShown(credits);
}

// A request on the text itself, or one for each channel it can be fitted to.
const asksOf = (open: Open, doc: Doc, one: Action, maxCost: number) =>
  one.action === "adapt"
    ? fittable(open.targets).map(({ channelId }) => ({
        maxCost,
        channelId,
        keys:
          open.box.kind === "base"
            ? takers(doc, open.box)
                .filter((taker) => taker.channelId === channelId)
                .map(variantKey)
            : undefined,
        asked: { action: one.action, text: open.text, channel_ids: [channelId] },
      }))
    : [{ maxCost, asked: askedOf(open, doc, one) }];

// An action no channel of the text has a use for is not offered.
const offered = (open: Open, one: Action, fitted: number | null) =>
  (one.action !== "adapt" || fitted !== null) &&
  (one.action !== "shorten" || open.targets.some(statesLength));

const labelOf = ({ sent }: Item) =>
  ACTIONS.find((one) => one.action === sent.action && one.language === sent.language)?.label;

function Actions({
  open,
  doc,
  writing,
  session,
  figures,
}: {
  open: Open;
  doc: Doc;
  writing: Writing;
  session: Session;
  figures: Estimate;
}) {
  const { fitted } = figures;
  const needs = useNeedsServer();
  const shown = useShown();
  const shortening = useShortening(open, shown);
  const busy = isBusy(session);
  const pressed = session.items[0]?.sent;
  const channels = fittable(open.targets).length;
  return (
    <div data-testid="ai-actions" className="flex flex-wrap items-start gap-2">
      {ACTIONS.filter((one) => offered(open, one, fitted)).map((one) => {
        const mine = busy && pressed?.action === one.action && pressed.language === one.language;
        // An action is offered only where its figure is known.
        const cost = costOf(figures, one.action === "adapt") ?? 0;
        const run = () => writing.start(open.id, asksOf(open, doc, one, cost));
        return (
          <div key={one.key} className="flex flex-col items-start gap-1">
            <Button
              data-testid={`ai-action-${one.key}`}
              busy={mine}
              onPress={() => void run()}
              {...(busy && !mine ? { "aria-disabled": true } : {})}
              {...(one.action === "shorten" ? shortening.unavailable : {})}
              {...needs}
            >
              {one.label}
            </Button>
            {one.action === "shorten" && shortening.line ? (
              <p data-testid="ai-shorten-to" className="text-sm text-text-muted">
                {shortening.line}
              </p>
            ) : null}
            {one.action === "adapt" && fitted !== null ? (
              <FittedCost credits={fitted} count={channels} />
            ) : null}
          </div>
        );
      })}
      {busy ? (
        <p data-testid="ai-running" className="basis-full text-sm text-text-muted">
          <Trans id="ai.write.running">Closing this does not stop the request. It still counts.</Trans>
        </p>
      ) : null}
    </div>
  );
}

interface BlockedProps {
  error: Parameters<typeof refusalText>[0];
  workspace: string;
  onRetry: () => void;
}

function Blocked({ error, workspace, onRetry }: BlockedProps) {
  const needs = useNeedsServer();
  return (
    <div data-testid="ai-blocked" className="flex flex-col items-start gap-2">
      <p role="alert" className="text-sm">
        {refusalText(error)}
      </p>
      <Managers workspace={workspace} />
      <Button data-testid="ai-blocked-retry" onPress={onRetry} {...needs}>
        <Trans id="ai.write.retry">Try again</Trans>
      </Button>
    </div>
  );
}

function CostLines({ figures }: { figures: Estimate }) {
  const money = useMoney();
  const { model: chosen, key_source, each } = figures;
  const cost = money(dollarsOf(each));
  const model = isolate(chosen);
  return (
    <div className="flex flex-col gap-1 break-words text-sm text-text-muted" data-testid="ai-cost">
      <p>
        {key_source === "workspace" ? (
          <Trans id="ai.write.key_workspace">{model}, with this workspace's key</Trans>
        ) : (
          <Trans id="ai.write.key_org">{model}, with the organization's key</Trans>
        )}
      </p>
      <p>
        <Trans id="ai.write.cost">Up to {cost} each time</Trans>
      </p>
    </div>
  );
}

// Before anything runs: what stands in the way, or what it costs and what can be asked.
function Offer(props: PanelProps & { open: Open; priced: Priced; retry: () => void; writing: Writing }) {
  const { open, doc, priced, writing, workspace } = props;
  if (open.text.length > MOST_TEXT || priced.status === "too_long") {
    return (
      <p role="alert" data-testid="ai-too-long">
        <Trans id="ai.write.too_long">This text is too long for the assistant.</Trans>
      </p>
    );
  }
  if (open.text.trim() === "") return null;
  const refused = priced.status === "blocked" ? priced.error : writing.blocked;
  if (refused) return <Blocked error={refused} workspace={workspace} onRetry={props.retry} />;
  if (priced.status === "failed") {
    return (
      <ErrorPanel
        error={priced.error}
        onRetry={props.retry}
        what={<Trans id="ai.write.title">Writing assistant</Trans>}
      />
    );
  }
  if (priced.status !== "ready") {
    return <LoadingStatus shape="detail" label={<Trans id="system.loading">Loading</Trans>} />;
  }
  return (
    <>
      <CostLines figures={priced.figures} />
      <Actions
        open={open}
        doc={doc}
        writing={writing}
        session={writing.sessionOf(open.id)}
        figures={priced.figures}
      />
    </>
  );
}

function BoxName({ open }: { open: Open }) {
  const { box, targets } = open;
  return (
    <p className="break-words text-sm text-text-muted" data-testid="ai-box">
      {box.kind === "base" ? (
        <Trans id="composer.base.label">Post text</Trans>
      ) : box.kind === "channel" ? (
        <Trans id="composer.variant.label">Text for this channel</Trans>
      ) : (
        <Trans id="composer.parts.label">Part {box.index + 1}</Trans>
      )}
      {box.kind === "base" ? null : (
        <>
          {" "}
          <DirText>{targets[0]?.name ?? ""}</DirText>
        </>
      )}
    </p>
  );
}

function Results({
  open,
  props,
  writing,
  provider,
  keepFocus,
  figures,
}: {
  open: Open;
  props: PanelProps;
  writing: Writing;
  provider: string;
  keepFocus: () => void;
  figures: Estimate | undefined;
}) {
  const { doc, workspace, channels } = props;
  const session = writing.sessionOf(open.id);
  const busy = isBusy(session);
  // A channel taken off the post takes its suggestion with it.
  const stillThere = (item: Item) =>
    !item.keys || doc.variants.some((one) => item.keys?.includes(variantKey(one)));
  // A fitted post is counted by the texts it goes into, whether or not they still follow the box.
  const targetsFor = (item: Item) => (item.keys ? targetsAt(doc, item.keys, channels) : open.targets);
  const shown = session.items.filter(stillThere);
  // Told apart by their actions only where there is more than one action's suggestion.
  const mixed = new Set(shown.map(({ sent }) => `${sent.action} ${sent.language ?? ""}`)).size > 1;
  const used = Object.keys(session.undos);
  const pressed = (act: () => unknown) => () => {
    keepFocus();
    void act();
  };
  return (
    <>
      {/* Always there, so a use is heard. */}
      <p role="status" className={used.length === 0 ? "sr-only" : undefined}>
        {used.length === 0 ? null : <Trans id="ai.write.used">Text replaced.</Trans>}
      </p>
      {used.map((target) => (
        <div key={target} className="flex flex-wrap items-center gap-3" data-testid="ai-used">
          {target === "" ? null : <DirText>{props.channels.nameOf(target)}</DirText>}
          <Button data-testid="ai-undo" onPress={pressed(() => writing.undo(open.id, target))}>
            <Trans id="ai.write.undo">Undo</Trans>
          </Button>
        </div>
      ))}
      {shown.map((item) => (
        <Suggestion
          key={item.sent.request_id}
          item={item}
          kind={mixed ? labelOf(item) : undefined}
          targets={targetsFor(item)}
          name={item.channelId ? props.channels.nameOf(item.channelId) : ""}
          changed={boxText(doc, open.box) !== item.sent.text}
          provider={provider}
          workspace={workspace}
          busy={busy}
          onEdit={(draft) => writing.edit(open.id, item, draft)}
          onUse={pressed(() => writing.take(open.id, open.box, item))}
          onDiscard={pressed(() => writing.discard(open.id, item))}
          onRetry={pressed(() => {
            const cost = figures && costOf(figures, item.channelId !== undefined);
            writing.retry(open.id, item, cost);
          })}
        />
      ))}
    </>
  );
}

export function AssistantPanel(props: PanelProps) {
  const { workspace, doc, box, onClose } = props;
  // The price is read by the hook below, which needs this one's answers first.
  const readAgain = useRef<(() => void) | null>(null);
  const onPriceChanged = () => readAgain.current?.();
  const writing = useWriting({ workspace, doc, onUpdate: props.onUpdate, onPriceChanged });
  const sheet = useRef<HTMLElement>(null);
  // A pressed button that goes away would drop the focus out of the panel, and Escape with it.
  const keepFocus = () => sheet.current?.focus();
  const nameOf = useProviderName();
  const open = openOf(props, writing.idOf);
  const { priced, retry } = useEstimate({
    workspace,
    box: open?.id ?? null,
    wanted: wantedOf(open, doc),
    onRead: writing.clearBlocked,
  });
  readAgain.current = retry;
  // A text that is gone takes its panel with it.
  const gone = box !== null && open === null;
  useEffect(() => {
    if (gone) onClose();
  }, [gone, onClose]);
  if (!open) return null;
  const provider = priced.status === "ready" ? nameOf(priced.figures.provider, null) : "";
  return (
    <Frame onClose={onClose}>
      {/* A new text takes the focus again. */}
      <AriaDialog
        ref={sheet}
        key={JSON.stringify(box)}
        className="flex min-h-0 flex-col gap-4 overflow-y-auto p-6 outline-none"
      >
        <div className="flex items-center justify-between gap-3">
          <Heading slot="title" className="font-heading text-xl">
            <Trans id="ai.write.title">Writing assistant</Trans>
          </Heading>
          <Button data-testid="ai-close" onPress={onClose}>
            <Trans id="composer.library.close">Close</Trans>
          </Button>
        </div>
        <BoxName open={open} />
        <Offer
          {...props}
          open={open}
          priced={priced}
          writing={writing}
          retry={() => {
            keepFocus();
            retry();
          }}
        />
        <Results
          open={open}
          props={props}
          writing={writing}
          provider={provider}
          keepFocus={keepFocus}
          figures={priced.status === "ready" ? priced.figures : undefined}
        />
      </AriaDialog>
    </Frame>
  );
}
