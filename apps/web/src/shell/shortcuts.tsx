import type { MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { useMatch, useParams } from "react-router";
import { useMoveKey, useShortcuts } from "../account/prefs";
import { Dialog } from "../ui/dialog";

// Where a shortcut works: it is listed only there, so the list never promises a key that does nothing.
interface Place {
  /** A workspace is open. */
  readonly workspace: boolean;
  readonly calendar: boolean;
  /** The person turned single-key shortcuts on. */
  readonly singleKey: boolean;
  readonly moveKey: string;
}

interface Shortcut {
  readonly id: string;
  readonly keys: (place: Place) => string;
  readonly does: MessageDescriptor;
  readonly works: (place: Place) => boolean;
}

// Every keyboard shortcut of the app, so the list cannot fall behind a new one.
const SHORTCUTS: readonly Shortcut[] = [
  {
    id: "switch",
    keys: () => "Ctrl/Cmd+K",
    does: msg({ id: "shell.shortcuts.switch", message: "Switch workspace" }),
    works: (place) => place.workspace,
  },
  {
    id: "move",
    keys: (place) => place.moveKey.toUpperCase(),
    does: msg({
      id: "shell.shortcuts.move",
      message: "Move the post you are on to another day (calendar)",
    }),
    works: (place) => place.calendar && place.singleKey,
  },
];

function usePlace(): Place {
  const { ws } = useParams();
  return {
    workspace: ws !== undefined,
    calendar: useMatch("/w/:ws/calendar") !== null,
    singleKey: useShortcuts(),
    moveKey: useMoveKey(),
  };
}

export function ShortcutsDialog({
  isOpen,
  onOpenChange,
}: {
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { t } = useLingui();
  const place = usePlace();
  const listed = SHORTCUTS.filter((shortcut) => shortcut.works(place));
  return (
    <Dialog
      title={<Trans id="shell.shortcuts.title">Keyboard shortcuts</Trans>}
      isOpen={isOpen}
      onOpenChange={onOpenChange}
    >
      {listed.length === 0 ? (
        <p>
          <Trans id="shell.shortcuts.none">There are no keyboard shortcuts on this screen.</Trans>
        </p>
      ) : (
        <dl className="grid grid-cols-[auto_1fr] gap-x-5 gap-y-3">
          {listed.map((shortcut) => (
            <div key={shortcut.id} className="contents">
              <dt>
                <kbd dir="ltr" className="font-mono">
                  {shortcut.keys(place)}
                </kbd>
              </dt>
              <dd>{t(shortcut.does)}</dd>
            </div>
          ))}
        </dl>
      )}
    </Dialog>
  );
}
