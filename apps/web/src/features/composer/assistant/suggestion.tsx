import { plural } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import type { ReactNode } from "react";
import { refusalText } from "../../../i18n/reason-words";
import { useNeedsServer } from "../../../shell/offline-banner";
import { Button } from "../../../ui/button";
import { DirText, isolate, nameList } from "../../../ui/dir-text";
import { ErrorPanel } from "../../../ui/error-panel";
import { TextArea } from "../../../ui/text-area";
import { countersOf } from "../composer-data";
import { CounterLine } from "../counters";
import { useShown } from "../helpers/variables-context";
import { Managers } from "./managers";
import { asSent, overOn, type Target } from "./targets";
import type { Item } from "./use-writing";
import { type Failure, failureOf, sameRequest } from "./writing-api";

interface ItemActions {
  onEdit: (draft: string) => void;
  onUse: () => void;
  onDiscard: () => void;
  onRetry: () => void;
}

interface Props extends ItemActions {
  item: Item;
  /** The action's name, where the suggestions of a text are of more than one. */
  kind?: ReactNode;
  /** The channel a fitted post is for. */
  name: string;
  targets: readonly Target[];
  /** The box no longer reads as it did when this was asked. */
  changed: boolean;
  provider: string;
  workspace: string;
  /** Another request of this text is on its way. */
  busy: boolean;
}

function FailureWords({ failure, item, provider }: { failure: Failure; item: Item; provider: string }) {
  const name = provider;
  switch (failure) {
    case "lost":
      return <Trans id="ai.write.lost">We did not get the answer. Try again; it is not counted twice.</Trans>;
    case "running":
      return <Trans id="ai.write.still_running">Your request is still running. Try again in a moment.</Trans>;
    case "gone":
      return (
        <Trans id="ai.write.lost_counted">
          The answer was lost, and the request was counted. Trying again is a new request.
        </Trans>
      );
    case "no_answer":
      return <Trans id="ai.write.no_answer">{name} did not answer. Nothing in your post changed.</Trans>;
    case "key_refused":
      return <Trans id="ai.write.refused_key">{name} refused the key. Nothing in your post changed.</Trans>;
    case "too_long":
      return <Trans id="ai.write.too_long">This text is too long for the assistant.</Trans>;
    case "price_changed":
      return (
        <Trans id="ai.write.price_changed">
          The cost has changed, so nothing was sent. Check the new figure above, then try again.
        </Trans>
      );
    default:
      return refusalText(item.failure);
  }
}

function Failed(props: Props & { fitted: boolean }) {
  const { item, provider, workspace, onRetry, busy, fitted } = props;
  const needs = useNeedsServer();
  if (!item.failure) return null;
  const failure = failureOf(item.failure);
  return (
    <div className="flex flex-col items-start gap-2">
      <p role="alert" data-testid="ai-failure" data-failure={failure} className="text-sm text-danger">
        <FailureWords failure={failure} item={item} provider={provider} />
      </p>
      {failure === "key_refused" || failure === "blocked" ? <Managers workspace={workspace} /> : null}
      {fitted || sameRequest(failure) ? (
        <Button
          data-testid="ai-retry"
          onPress={onRetry}
          {...(busy ? { "aria-disabled": true } : {})}
          {...needs}
        >
          <Trans id="ai.write.retry">Try again</Trans>
        </Button>
      ) : null}
    </div>
  );
}

// What a person should know before the suggestion can reach the post.
function Warnings({ item, targets, changed }: Props) {
  const { t } = useLingui();
  const shown = useShown();
  const { answer, draft } = item;
  if (!answer) return null;
  const words = nameList(answer.banned_words);
  return (
    <div className="flex flex-col gap-2 text-sm" data-testid="ai-warnings">
      {changed ? (
        <p data-testid="ai-changed">
          <Trans id="ai.write.changed">Your text changed after this suggestion was made.</Trans>
        </p>
      ) : null}
      {answer.new_links.length === 0 ? null : (
        <div data-testid="ai-new-links">
          <p>
            <Trans id="ai.write.new_links">This text adds links that were not in yours:</Trans>
          </p>
          <ul className="list-disc ps-5">
            {answer.new_links.map((link) => (
              <li key={link} className="break-all">
                <DirText dir="ltr">{link}</DirText>
              </li>
            ))}
          </ul>
        </div>
      )}
      {answer.banned_words.length === 0 ? null : (
        <p data-testid="ai-banned">
          <Trans id="ai.write.banned">This text has words your workspace does not use: {words}</Trans>
        </p>
      )}
      {targets.map((target) => {
        const count = overOn(target, draft, shown);
        if (count === 0) return null;
        const name = isolate(target.name);
        return (
          <p key={target.channelId} data-testid="ai-over" className="text-danger">
            {t({
              id: "ai.write.over",
              message: `${plural(count, { one: "# character", other: "# characters" })} over the limit for ${name}.`,
            })}
          </p>
        );
      })}
      {answer.state === "cut" ? (
        <p data-testid="ai-cut">
          <Trans id="ai.write.cut">The answer stopped before its end.</Trans>
        </p>
      ) : null}
    </div>
  );
}

function Suggested(props: Props) {
  const { item, targets, onEdit, onUse, onDiscard } = props;
  const { t } = useLingui();
  const shown = useShown();
  const needs = useNeedsServer();
  return (
    <div className="flex flex-col gap-3">
      <TextArea
        label={t({ id: "ai.write.suggestion", message: "Suggested text" })}
        testId="ai-suggestion"
        value={item.draft}
        onChange={onEdit}
      />
      <div className="flex flex-col gap-1 text-sm text-text-muted">
        {targets.map((target) => (
          <div key={target.channelId} className="flex flex-wrap gap-x-3">
            <DirText>{target.name}</DirText>
            <CounterLine
              testId={`ai-counter-${item.sent.request_id}-${target.channelId}`}
              counters={countersOf(target.provider, shown(asSent(target, item.draft)), target.sent)}
            />
          </div>
        ))}
      </div>
      <Warnings {...props} />
      {item.useFailure ? (
        <ErrorPanel
          focusOnMount
          error={item.useFailure}
          what={<Trans id="composer.helpers.save_failed.what">We could not save this</Trans>}
        />
      ) : null}
      <div className="flex flex-wrap gap-3">
        <Button data-testid="ai-use" busy={item.using === true} onPress={onUse} {...needs}>
          <Trans id="ai.write.use">Use this text</Trans>
        </Button>
        <Button data-testid="ai-discard" onPress={onDiscard}>
          <Trans id="ai.write.discard">Discard</Trans>
        </Button>
      </div>
    </div>
  );
}

/** One request and what came of it, under its channel's name where it was fitted to one. */
export function Suggestion(props: Props) {
  const { item, name, kind } = props;
  const fitted = item.channelId !== undefined;
  const Named = kind ? "h4" : "h3";
  const waiting = item.status === "waiting" || item.status === "running";
  return (
    <section
      data-testid="ai-item"
      data-status={item.status}
      data-channel={item.channelId}
      className="flex flex-col gap-2"
    >
      {kind ? (
        <h3 data-testid="ai-kind" className="font-medium">
          {kind}
        </h3>
      ) : null}
      {fitted ? (
        <Named className="break-words font-medium">
          <DirText>{name}</DirText>
        </Named>
      ) : null}
      {/* Always there, so the answer is heard when it arrives. */}
      <p role="status" className="sr-only">
        {item.status === "done" ? <Trans id="ai.write.ready">The suggested text is ready.</Trans> : null}
      </p>
      {fitted && waiting ? (
        <p data-testid="ai-waiting" className="text-sm text-text-muted">
          <Trans id="ai.write.waiting">Waiting</Trans>
        </p>
      ) : null}
      {item.status === "failed" ? <Failed {...props} fitted={fitted} /> : null}
      {item.status === "done" ? <Suggested {...props} /> : null}
    </section>
  );
}
