import { Trans } from "@lingui/react/macro";
import type { AiLevel } from "@shoutory/core/provenance";
import { useId, useRef } from "react";
import { Button } from "../../../ui/button";
import { AiMark } from "../../approval/ai-mark";
import { type Doc, textOf, type VariantDoc, variantKey, withVariant } from "../composer-data";

// What AI wrote, as the composer says it. Outside the assistant, so a mark stays where the assistant is off.

// Wholly AI's only while every text is exactly an accepted answer, as the server judges it on a save.
const levelOf = (doc: Doc, texts: readonly string[]): AiLevel =>
  texts.every((text) => doc.aiExact?.includes(text)) ? "full" : "some";

function MarkLine({ level, onRemove }: { level: AiLevel; onRemove: (() => void) | undefined }) {
  const help = useId();
  const root = useRef<HTMLDivElement>(null);
  const remove = () => {
    // The button goes with the mark; the focus returns to the text it stood under.
    root.current?.parentElement?.querySelector("textarea")?.focus();
    onRemove?.();
  };
  return (
    <div ref={root} className="flex flex-wrap items-center gap-3">
      <AiMark level={level} />
      {onRemove ? (
        <>
          <Button data-testid="ai-mark-remove" onPress={remove} aria-describedby={help}>
            <Trans id="ai.mark.remove">Remove the mark</Trans>
          </Button>
          <p id={help} className="text-sm text-text-muted">
            <Trans id="ai.mark.remove_help">Do this only when the text is your own again.</Trans>
          </p>
        </>
      ) : null}
    </div>
  );
}

interface Props {
  doc: Doc;
  onDoc: (doc: Doc) => void;
  readOnly: boolean;
}

/** The shared text's mark; taking it off takes it off every channel that follows the text. */
export function BaseMark({ doc, onDoc, readOnly }: Props) {
  if (!doc.baseIds?.length) return null;
  // A follower keeps the ids of its own thread parts.
  const remove = () => {
    const shared = new Set(doc.baseIds);
    const rest = (one: VariantDoc) => (one.aiIds ?? []).filter((id) => !shared.has(id));
    onDoc({
      ...doc,
      baseIds: [],
      variants: doc.variants.map((one) => (one.override === null ? { ...one, aiIds: rest(one) } : one)),
    });
  };
  return <MarkLine level={levelOf(doc, [doc.base])} onRemove={readOnly ? undefined : remove} />;
}

/** One channel's mark, over its text, its thread and its first comment. */
export function VariantMark({ variant, doc, onDoc, readOnly }: Props & { variant: VariantDoc }) {
  const texts = [textOf(doc, variant), ...variant.threadParts, variant.firstComment].filter(
    (text) => text !== "",
  );
  // A language just added holds its channel's answers and no words: nothing to mark yet.
  if (!variant.aiIds?.length || texts.length === 0) return null;
  const remove = () => onDoc(withVariant(doc, variantKey(variant), { aiIds: [] }));
  return <MarkLine level={levelOf(doc, texts)} onRemove={readOnly ? undefined : remove} />;
}
