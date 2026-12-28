import { Trans, useLingui } from "@lingui/react/macro";
import { useEffect, useState } from "react";
import { FieldError, Input, Label, TextField } from "react-aria-components";
import { Button } from "../../ui/button";
import { LocalizedDateTime, LocalizedNumber } from "../../ui/localized";
import {
  canonicalLocale,
  type Doc,
  hasRecord,
  isToBeSent,
  MAX_VARIANTS,
  mediaOf,
  type Target,
  type VariantDoc,
  variantKey,
  withLanguage,
  withVariant,
} from "./composer-data";

const SUGGESTED = ["en", "ar"] as const;
const SUGGESTIONS_ID = "variant-language-suggestions";

interface Props {
  variant: VariantDoc;
  doc: Doc;
  onDoc: (doc: Doc) => void;
  onTab: (tab: string) => void;
  readOnly: boolean;
  /** The id of the words that say why the languages of the post are fixed; null while they can change. */
  fixed: string | null;
}

const describedBy = (id: string | null) => (id === null ? {} : { "aria-describedby": id });

type Problem = "invalid" | "taken" | null;

// The language the text is checked as: none for an empty field, nothing for a tag that is not one.
function judge(text: string, doc: Doc, variant: VariantDoc): { locale: string | null; problem: Problem } {
  const trimmed = text.trim();
  const locale = trimmed === "" ? null : canonicalLocale(trimmed);
  if (locale === undefined) return { locale: null, problem: "invalid" };
  const taken = doc.variants.some(
    (one) => one !== variant && one.channelId === variant.channelId && one.locale === locale,
  );
  return { locale, problem: taken ? "taken" : null };
}

function useProblemWords() {
  const { t } = useLingui();
  return (problem: Problem): string | undefined => {
    if (problem === "invalid") {
      return t({ id: "composer.language.invalid", message: "Enter a language tag such as en, ar or fr-CA." });
    }
    if (problem === "taken") {
      return t({
        id: "composer.language.taken",
        message: "This channel already has a variant in that language.",
      });
    }
    return undefined;
  };
}

function Suggestions() {
  return (
    <datalist id={SUGGESTIONS_ID}>
      {SUGGESTED.map((tag) => (
        <option key={tag} value={tag} />
      ))}
    </datalist>
  );
}

/** The language of one variant: free while the variant has no posting record, fixed once it has one. */
export function VariantLanguage(props: Props & { locked: boolean; refused: boolean }) {
  const { variant, doc, onDoc, onTab, readOnly, locked, refused, fixed } = props;
  const held = locked || fixed !== null;
  const { t } = useLingui();
  const words = useProblemWords();
  const [text, setText] = useState(variant.locale ?? "");
  const [problem, setProblem] = useState<Problem>(null);
  useEffect(() => {
    setText(variant.locale ?? "");
    setProblem(null);
  }, [variant.locale]);
  const change = (next: string) => {
    setText(next);
    setProblem(judge(next, doc, variant).problem);
  };
  // The language is taken when the field is left or Enter is pressed, so the tab and the saves do not follow each letter.
  const commit = () => {
    const judged = judge(text, doc, variant);
    setProblem(judged.problem);
    if (judged.problem !== null || judged.locale === variant.locale) return;
    onDoc(withVariant(doc, variantKey(variant), { locale: judged.locale }));
    onTab(variantKey({ channelId: variant.channelId, locale: judged.locale }));
  };
  const message = words(problem);
  return (
    <div className="flex flex-col gap-2">
      <TextField
        value={text}
        onChange={change}
        isReadOnly={held || readOnly}
        isInvalid={message !== undefined}
        className="flex flex-col gap-2"
      >
        <Label className="text-sm font-medium">
          <Trans id="composer.language.label">Language</Trans>
        </Label>
        <Input
          data-testid="variant-locale"
          aria-disabled={held || undefined}
          {...describedBy(fixed)}
          dir="ltr"
          list={SUGGESTIONS_ID}
          onBlur={commit}
          onKeyDown={(event) => {
            if (event.key === "Enter") commit();
          }}
          placeholder={t({ id: "composer.ph.language", message: "en-GB" })}
          className="min-h-10 pointer-coarse:min-h-11 rounded-md border border-border-control bg-surface px-3 text-md outline-offset-2 focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-60"
        />
        <FieldError className="text-sm text-danger">{message}</FieldError>
      </TextField>
      <Suggestions />
      {locked && fixed === null ? (
        <p className="text-sm text-text-muted" data-testid="variant-locale-locked">
          <Trans id="composer.language.locked">
            This variant has a posting record, so its language cannot change.
          </Trans>
        </p>
      ) : null}
      {refused ? (
        <p role="alert" className="text-sm text-danger" data-testid="variant-locale-refusal">
          <Trans id="composer.language.refused">
            The language was not changed: this variant has a posting record.
          </Trans>
        </p>
      ) : null}
    </div>
  );
}

/** Another language for the same channel: a new variant that follows the base until it is edited. */
export function AddLanguage({ variant, doc, onDoc, onTab, readOnly, fixed }: Props) {
  const { t } = useLingui();
  const words = useProblemWords();
  const free = SUGGESTED.find(
    (tag) => !doc.variants.some((one) => one.channelId === variant.channelId && one.locale === tag),
  );
  const [text, setText] = useState(free ?? "");
  if (readOnly) return null;
  const judged = judge(text, doc, { ...variant, locale: null });
  const full = doc.variants.length >= MAX_VARIANTS;
  const empty = text.trim() === "";
  const problem = empty ? null : judged.problem;
  const blocked = fixed !== null || full || empty || problem !== null;
  const add = () => {
    if (blocked || judged.locale === null) return;
    onDoc(withLanguage(doc, variantKey(variant), judged.locale));
    onTab(variantKey({ channelId: variant.channelId, locale: judged.locale }));
    setText("");
  };
  const cap = MAX_VARIANTS;
  const reason =
    full && fixed === null
      ? t({
          id: "composer.language.full",
          message: `A post holds at most ${cap} variants, so no language can be added.`,
        })
      : undefined;
  return (
    <div className="flex flex-wrap items-end gap-3">
      <TextField
        value={text}
        onChange={setText}
        isReadOnly={fixed !== null}
        isInvalid={problem !== null}
        className="flex flex-col gap-2"
      >
        <Label className="text-sm font-medium">
          <Trans id="composer.language.add_label">New language</Trans>
        </Label>
        <Input
          data-testid="add-language-input"
          aria-disabled={fixed !== null || undefined}
          {...describedBy(fixed)}
          placeholder={t({ id: "composer.ph.add_language", message: "ar" })}
          dir="ltr"
          list={SUGGESTIONS_ID}
          className="min-h-10 pointer-coarse:min-h-11 rounded-md border border-border-control bg-surface px-3 text-md outline-offset-2 focus-visible:outline-2 focus-visible:outline-focus"
        />
        <FieldError className="text-sm text-danger">{words(problem)}</FieldError>
      </TextField>
      <Button
        data-testid="add-language"
        aria-disabled={blocked}
        {...describedBy(fixed)}
        {...(reason === undefined ? {} : { reason })}
        onPress={add}
      >
        <Trans id="composer.language.add">Add a language</Trans>
      </Button>
    </div>
  );
}

interface RemoveProps {
  variant: VariantDoc;
  doc: Doc;
  /** What the server holds for the variant: its schedule and whether it has a posting record. */
  target: Target | undefined;
  readOnly: boolean;
  fixed: string | null;
  onRemove: () => void;
}

function Impact({ variant, doc, target }: Pick<RemoveProps, "variant" | "doc" | "target">) {
  const files = mediaOf(doc, variant).length;
  const at = target?.due_at ? new Date(target.due_at) : null;
  return (
    <ul className="list-disc ps-6 text-sm" data-testid="variant-remove-impact">
      <li>
        <Trans id="composer.language.impact.text">Its text for this channel</Trans>
      </li>
      <li>
        <Trans id="composer.language.impact.files">
          Files attached: <LocalizedNumber value={files} />
        </Trans>
      </li>
      <li>
        {at === null ? (
          <Trans id="composer.language.impact.unscheduled">It is not scheduled.</Trans>
        ) : (
          <Trans id="composer.language.impact.scheduled">
            It no longer goes out at <LocalizedDateTime value={at} timeZone={target?.due_tz ?? "UTC"} />.
          </Trans>
        )}
      </li>
    </ul>
  );
}

/** Takes one language of a channel out of the post: the impact is shown first, and a variant with a record stays. */
export function RemoveLanguage(props: RemoveProps) {
  const { t } = useLingui();
  const [asking, setAsking] = useState(false);
  const { variant, target, readOnly } = props;
  if (variant.locale === null || readOnly) return null;
  const { fixed } = props;
  const recorded = target !== undefined && hasRecord(target);
  const due = target !== undefined && isToBeSent(target);
  const locked = fixed !== null || recorded || due;
  const why = recorded
    ? t({
        id: "composer.language.remove_locked",
        message: "This variant has a posting record, so it cannot be removed.",
      })
    : due
      ? t({
          id: "composer.language.remove_scheduled",
          message: "Unschedule this channel first, then remove the language.",
        })
      : null;
  if (asking && !locked) {
    return (
      <div className="flex flex-col items-start gap-2">
        <p className="font-medium">
          <Trans id="composer.language.remove_ask">
            Remove this language from the post? This goes with it:
          </Trans>
        </p>
        <Impact variant={variant} doc={props.doc} target={target} />
        <div className="flex flex-wrap gap-3">
          <Button data-testid="variant-remove-confirm" onPress={props.onRemove}>
            <Trans id="composer.language.remove_confirm">Remove this language</Trans>
          </Button>
          <Button data-testid="variant-remove-cancel" onPress={() => setAsking(false)}>
            <Trans id="composer.language.remove_cancel">Keep it</Trans>
          </Button>
        </div>
      </div>
    );
  }
  return (
    <Button
      data-testid="variant-remove"
      aria-disabled={locked}
      {...describedBy(fixed)}
      {...(why !== null && fixed === null ? { reason: why } : {})}
      onPress={() => setAsking(true)}
    >
      <Trans id="composer.language.remove">Remove this language</Trans>
    </Button>
  );
}
