import { Trans } from "@lingui/react/macro";
import { type ComponentType, createContext, type ReactNode, useContext, useRef, useState } from "react";
import { Dialog as AriaDialog, Heading } from "react-aria-components";
import { ApiError } from "../../../http/client";
import { isChunkFailure } from "../../../stale-chunk";
import { Button } from "../../../ui/button";
import { SrName } from "../../../ui/dir-text";
import { ErrorPanel } from "../../../ui/error-panel";
import { LoadingStatus } from "../../../ui/loading-status";
import type { Box } from "./boxes";
import { Frame } from "./frame";
import type { PanelProps } from "./panel";

type Open = (box: Box, opener: HTMLElement) => void;
const Assistant = createContext<Open | null>(null);

/** The button beside a text, where the assistant is on, the person may write and there are words. */
export function AssistantButton({
  box,
  text,
  readOnly,
  name,
}: {
  box: Box;
  text: string;
  readOnly: boolean;
  /** Tells the buttons of one tab apart. */
  name?: ReactNode;
}) {
  const open = useContext(Assistant);
  if (!open || readOnly || text.trim() === "") return null;
  return (
    <div>
      <Button data-testid="ai-open" onPress={(event) => open(box, event.target as HTMLElement)}>
        <Trans id="ai.write.title">Writing assistant</Trans>
        {name ? <SrName>{name}</SrName> : null}
      </Button>
    </div>
  );
}

type Panel = ComponentType<PanelProps>;

// The panel's code is fetched when it is first opened: most visits to the composer never ask.
function usePanel() {
  const [panel, setPanel] = useState<{ Panel: Panel } | null>(null);
  const [failed, setFailed] = useState(false);
  const load = async () => {
    setFailed(false);
    try {
      const loaded = await import("./panel");
      setPanel({ Panel: loaded.AssistantPanel });
    } catch (error) {
      if (!isChunkFailure(error)) throw error;
      setFailed(true);
    }
  };
  return { panel, failed, load };
}

// What stands in the panel's place until its code is here.
function Waiting({ failed, retry, onClose }: { failed: boolean; retry: () => void; onClose: () => void }) {
  return (
    <Frame onClose={onClose}>
      <AriaDialog className="flex min-h-0 flex-col gap-4 overflow-y-auto p-6 outline-none">
        <div className="flex items-center justify-between gap-3">
          <Heading slot="title" className="font-heading text-xl">
            <Trans id="ai.write.title">Writing assistant</Trans>
          </Heading>
          <Button data-testid="ai-close" onPress={onClose}>
            <Trans id="composer.library.close">Close</Trans>
          </Button>
        </div>
        {failed ? (
          <ErrorPanel
            testId="ai-load-failed"
            error={new ApiError("network", 0)}
            onRetry={retry}
            what={<Trans id="ai.write.title">Writing assistant</Trans>}
          />
        ) : (
          <LoadingStatus shape="detail" label={<Trans id="system.loading">Loading</Trans>} />
        )}
      </AriaDialog>
    </Frame>
  );
}

export function AssistantProvider({
  on,
  children,
  ...panelProps
}: Omit<PanelProps, "box" | "onClose"> & { on: boolean; children: ReactNode }) {
  const [box, setBox] = useState<Box | null>(null);
  const opener = useRef<HTMLElement | null>(null);
  const { panel, failed, load } = usePanel();
  const open: Open = (wanted, from) => {
    opener.current = from;
    setBox(wanted);
    if (!panel) void load();
    // Once the sheet is there, the page scrolls what was pressed out from under it.
    requestAnimationFrame(() => from.scrollIntoView?.({ block: "nearest" }));
  };
  const close = () => {
    setBox(null);
    // A text that went closes the panel too; the focus is not pulled from where the person is working.
    const at = document.activeElement;
    if (at !== document.body && !at?.closest("[data-ai-sheet]")) return;
    const back = opener.current?.isConnected ? opener.current : document.getElementById("main");
    back?.focus();
  };
  return (
    <Assistant.Provider value={on ? open : null}>
      {children}
      {on && panel ? <panel.Panel {...panelProps} box={box} onClose={close} /> : null}
      {on && !panel && box ? <Waiting failed={failed} retry={() => void load()} onClose={close} /> : null}
    </Assistant.Provider>
  );
}
