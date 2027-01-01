import { plural } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import type { ReactNode, RefObject } from "react";
import { Button as PlainButton } from "react-aria-components";
import { DirText, isolate } from "../../ui/dir-text";
import { LocalizedNumber } from "../../ui/localized";
import { useSettingWords } from "../../ui/setting-words";
import { type Counter, type Doc, type Issue, overBy, type Warned } from "./composer-data";

function Warning() {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" className="size-4 fill-none stroke-current stroke-2">
      <path d="M12 3l10 18H2zM12 10v5M12 18v1" />
    </svg>
  );
}

export function CounterLine({ counters, testId }: { counters: readonly Counter[]; testId: string }) {
  if (counters.length === 0) return null;
  const over = overBy(counters);
  return (
    <span
      id={testId}
      data-testid={testId}
      data-over={over > 0}
      className="flex flex-wrap items-center gap-x-4 gap-y-1"
    >
      {counters.map((counter) => (
        <span key={counter.kind}>
          {counter.kind === "length" ? (
            <Trans id="composer.counter.length">
              <LocalizedNumber value={counter.used} /> of <LocalizedNumber value={counter.limit} />
            </Trans>
          ) : (
            <Trans id="composer.counter.bytes">
              <LocalizedNumber value={counter.used} /> of <LocalizedNumber value={counter.limit} /> bytes
            </Trans>
          )}
        </span>
      ))}
      <span aria-live="polite" className="flex items-center gap-1 text-danger">
        {over > 0 ? (
          <>
            <Warning />
            <span data-testid={`${testId}-over`}>
              <Trans id="composer.counter.over">
                <LocalizedNumber value={over} /> over
              </Trans>
            </span>
          </>
        ) : null}
      </span>
    </span>
  );
}

/** Why a send waits: how many of the checks have to be fixed first. */
export function useFixFirst() {
  const { t } = useLingui();
  return (blocking: number) =>
    t({
      id: "composer.publish.fix",
      message: plural(blocking, {
        one: `Fix ${blocking} problem in the checks first.`,
        other: `Fix ${blocking} problems in the checks first.`,
      }),
    });
}

export function useIssueWords() {
  const { t } = useLingui();
  const settings = useSettingWords();
  return (issue: Issue, channel: string): string => {
    switch (issue.reason) {
      case "link_invalid": {
        const name = settings.name(issue.key) ?? issue.key;
        return t({
          id: "composer.issue.link_invalid",
          message: `Enter a full link in “${name}” for ${channel}`,
        });
      }
      case "setting_too_long": {
        const name = settings.name(issue.key) ?? issue.key;
        return t({ id: "composer.issue.setting_too_long", message: `“${name}” is too long for ${channel}` });
      }
      case "too_long":
        return t({ id: "composer.issue.too_long", message: `The text is too long for ${channel}` });
      case "empty":
        return issue.key === "media"
          ? t({
              id: "composer.issue.needs_file",
              message: `Add a file for ${channel}. This kind of post needs one.`,
            })
          : t({ id: "composer.issue.empty", message: `Add text or a file for ${channel}` });
      case "too_many":
        return issue.gifAlone
          ? t({
              id: "composer.issue.gif_alone",
              message: `A GIF goes alone to ${channel}. Remove the other files, or remove the GIF.`,
            })
          : t({ id: "composer.issue.too_many", message: `There are too many files for ${channel}` });
      case "too_large":
        return t({
          id: "composer.issue.too_large",
          message: `The files together are too large for ${channel}`,
        });
      case "alt_too_long":
        return t({ id: "composer.issue.alt_too_long", message: `The alt text is too long for ${channel}` });
      case "unsupported":
        return t({ id: "composer.issue.unsupported", message: `${channel} cannot post this type` });
      case "variable_unresolved": {
        const names = (issue.names ?? []).map(isolate).join(", ");
        return t({
          id: "composer.issue.variable_unresolved",
          message: `The text for ${channel} still has variables with no saved value: ${names}. Add a value under Variables or remove the double braces; a literal pair of braces cannot be sent.`,
        });
      }
      default:
        return t({ id: "composer.issue.other", message: `This does not fit ${channel}` });
    }
  };
}

function useWarningWords(nameOf: (channelId: string) => string) {
  const { t } = useLingui();
  return (warning: Warned) => {
    const channel = isolate(nameOf(warning.channelId));
    if ("still" in warning)
      return t({
        id: "composer.warning.still",
        message: `This moving picture will stand still on ${channel}. It can still be scheduled.`,
      });
    const { cap, count } = warning;
    return t({
      id: "composer.warning.hashtags",
      message: `${channel} takes ${cap} hashtags and this text has ${count}. It can still be scheduled.`,
    });
  };
}

/** What a channel will make of the post that the person may not expect: said, never a reason to refuse it. */
export function Warnings({
  warnings,
  nameOf,
}: {
  warnings: readonly Warned[];
  nameOf: (channelId: string) => string;
}) {
  const words = useWarningWords(nameOf);
  if (warnings.length === 0) return null;
  return (
    <ul className="flex flex-col gap-2" data-testid="check-warnings">
      {warnings.map((warning) => (
        <li
          key={`${warning.variant}:${"still" in warning ? "still" : "hashtags"}`}
          data-testid="check-warning"
          className="flex items-center gap-3"
        >
          <Warning />
          <span>{words(warning)}</span>
        </li>
      ))}
    </ul>
  );
}

interface Named {
  nameOf: (channelId: string) => string;
  offOf: (channelId: string) => boolean;
}

/** The names of the picked channels that are turned off. */
export const turnedOff = (doc: Doc, channels: Named) =>
  [...new Set(doc.variants.map((variant) => variant.channelId))].filter(channels.offOf).map(channels.nameOf);

/** One line for each chosen channel that is turned off: the post is still accepted, and waits. */
export function OffLines({ names }: { names: readonly string[] }) {
  return names.map((name) => {
    const channel = isolate(name);
    return (
      <p key={name} data-testid="turned-off" className="flex items-center gap-3">
        <Warning />
        <Trans id="composer.channel_off">
          {channel} is turned off. The post is held there until you turn it on.
        </Trans>
      </p>
    );
  });
}

export function ValidationPanel({
  issues,
  warnings,
  doc,
  unsaved,
  unwritten,
  refusal,
  heading,
  channels,
  onGo,
}: {
  /** Nothing is written yet, so there is nothing to call fine. */
  unwritten: boolean;
  issues: readonly Issue[];
  warnings: readonly Warned[];
  doc: Doc;
  /** Says the latest changes are not saved: then nothing here says the post is fine. */
  unsaved: ReactNode;
  /** Why, and the button for it: outside the live region, which holds words only. */
  refusal: ReactNode;
  heading: RefObject<HTMLHeadingElement | null>;
  channels: Named;
  onGo: (issue: Issue) => void;
}) {
  const words = useIssueWords();
  const { nameOf } = channels;
  const off = turnedOff(doc, channels);
  return (
    <section aria-labelledby="composer-checks" data-testid="composer-checks" className="flex flex-col gap-2">
      <h2 ref={heading} tabIndex={-1} id="composer-checks" className="font-heading text-xl">
        <Trans id="composer.checks.title">Checks</Trans>
      </h2>
      {refusal}
      <div role="status">
        {unsaved}
        <OffLines names={off} />
        {issues.length === 0 ? (
          off.length > 0 || unsaved || unwritten ? null : (
            <Trans id="composer.checks.ok">Nothing stops this post from being scheduled.</Trans>
          )
        ) : (
          <ul className="flex flex-col gap-2">
            {issues.map((issue) => (
              <li
                key={`${issue.variant}-${issue.key}-${issue.reason}`}
                data-testid="check-issue"
                className="flex flex-wrap items-center gap-3"
              >
                <Warning />
                <span>
                  <DirText>{words(issue, nameOf(issue.channelId))}</DirText>
                  {issue.over === undefined ? null : (
                    <>
                      {" "}
                      <Trans id="composer.counter.over">
                        <LocalizedNumber value={issue.over} /> over
                      </Trans>
                    </>
                  )}
                </span>
                <PlainButton
                  data-testid="check-go"
                  onPress={() => onGo(issue)}
                  className="min-h-6 pointer-coarse:min-h-11 link-alone outline-offset-2 focus-visible:outline-2 focus-visible:outline-focus"
                >
                  <Trans id="composer.checks.go">Go to field</Trans>
                </PlainButton>
              </li>
            ))}
          </ul>
        )}
        <Warnings warnings={warnings} nameOf={nameOf} />
      </div>
    </section>
  );
}
