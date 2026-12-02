import { plural } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { formatNumber } from "../../../i18n/i18n";
import { Button } from "../../../ui/button";
import { useFormatPrefs } from "../../../ui/localized";
import type { Preset } from "../../links/links-data";
import { type Doc, type HashtagWarning, toDraft } from "../composer-data";
import { Warnings } from "../counters";
import type { Channels } from "../variant-editor";
import { HelpersDrawer } from "./helpers-drawer";
import { type Cursor, insertAt, utmLinkCount, withUtm } from "./insert";
import type { Made } from "./template-panel";

// The tab a field lives on: the base text is on the first tab, a channel's text and parts on the channel's own.
const tabOf = (field: string): string => (field === "text:all" ? "all" : field.slice(field.indexOf(":") + 1));

// The caret of the last text field that lost focus, so an insert from the drawer lands where the person was writing.
function useCursor(): React.RefObject<Cursor | null> {
  const cursor = useRef<Cursor | null>(null);
  useEffect(() => {
    const remember = (event: FocusEvent) => {
      const target = event.target;
      if (target instanceof HTMLTextAreaElement && target.dataset.field !== undefined) {
        cursor.current = {
          field: target.dataset.field,
          start: target.selectionStart,
          end: target.selectionEnd,
        };
      }
    };
    document.addEventListener("focusout", remember);
    return () => document.removeEventListener("focusout", remember);
  }, []);
  return cursor;
}

// Focus goes back to the field the text was written into, with the caret after it, once the field is drawn again.
function useRestoreCaret() {
  const wanted = useRef<{ field: string; caret: number } | null>(null);
  useEffect(() => {
    const target = wanted.current;
    if (target === null) return;
    const field = document.querySelector<HTMLTextAreaElement>(`[data-field="${target.field}"]`);
    if (field === null) return;
    wanted.current = null;
    field.focus();
    field.setSelectionRange(target.caret, target.caret);
  });
  return (field: string, caret: number) => {
    wanted.current = { field, caret };
  };
}

/** The button that opens the saved text, and the insert into the field the person was in. */
export function HelpersBar({
  workspace,
  postId,
  canEdit,
  doc,
  tab,
  channels,
  warnings,
  onDoc,
  onTab,
  onChanged,
}: {
  workspace: string;
  postId: string | undefined;
  canEdit: boolean;
  doc: Doc;
  tab: string;
  channels: Channels;
  /** Hashtag counts over what a channel documents, said again once text has been inserted. */
  warnings: readonly HashtagWarning[];
  onDoc: (doc: Doc) => void;
  onTab: (tab: string) => void;
  onChanged: () => void;
}) {
  const navigate = useNavigate();
  const cursor = useCursor();
  const restore = useRestoreCaret();
  const [open, setOpen] = useState(false);
  const [inserted, setInserted] = useState(false);
  const [utmLinks, setUtmLinks] = useState<number | null>(null);
  const { t } = useLingui();
  const shown = formatNumber(utmLinks ?? 0, useFormatPrefs());
  const lookupChannels = doc.variants
    .filter((variant) => channels.providerOf(variant.channelId)?.capabilities.includes("mentions_lookup"))
    .filter((variant, at, all) => all.findIndex((one) => one.channelId === variant.channelId) === at)
    .map((variant) => ({ id: variant.channelId, name: channels.nameOf(variant.channelId) }));
  const insert = (text: string) => {
    const done = insertAt(doc, cursor.current, tab, text);
    onDoc(done.doc);
    onTab(tabOf(done.field));
    cursor.current = { field: done.field, start: done.caret, end: done.caret };
    restore(done.field, done.caret);
    setInserted(true);
    setOpen(false);
  };
  const addUtm = (preset: Preset) => {
    setUtmLinks(utmLinkCount(doc, tab, preset));
    onDoc(withUtm(doc, tab, preset));
    setOpen(false);
  };
  const applied = (made: Made) =>
    void navigate(`/w/${workspace}/posts/${made.id}/edit`, { state: { dropped: made.dropped } });
  return (
    <div>
      <Button data-testid="helpers-open" onPress={() => setOpen(true)}>
        <Trans id="composer.helpers.open">Saved text</Trans>
      </Button>
      <div role="status" data-testid="helpers-warnings">
        {inserted ? <Warnings warnings={warnings} nameOf={channels.nameOf} /> : null}
      </div>
      <div role="status" data-testid="utm-result">
        {utmLinks === null
          ? null
          : t({
              id: "composer.helpers.utm.done",
              message: plural(utmLinks, {
                0: "No link in this text needed UTM parameters.",
                one: "UTM parameters were added to 1 link.",
                other: `UTM parameters were added to ${shown} links.`,
              }),
            })}
      </div>
      {open ? (
        <HelpersDrawer
          workspace={workspace}
          postId={postId}
          canEdit={canEdit}
          draft={doc.variants.length > 0 ? toDraft(doc) : null}
          lookupChannels={lookupChannels}
          onInsert={insert}
          onUtm={addUtm}
          onApplied={applied}
          onChanged={onChanged}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </div>
  );
}
