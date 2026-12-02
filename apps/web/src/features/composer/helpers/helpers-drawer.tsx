import { Trans, useLingui } from "@lingui/react/macro";
import type { Draft } from "@shoutory/core/content";
import { useState } from "react";
import { Tab, TabList, TabPanel, Tabs } from "react-aria-components";
import { Button } from "../../../ui/button";
import { Dialog } from "../../../ui/dialog";
import type { Preset } from "../../links/links-data";
import { type LookupChannel, MentionPanel } from "./mention-panel";
import { type Made, TemplatePanel } from "./template-panel";
import { type TextKind, TextPanel } from "./text-panel";
import { UtmPanel } from "./utm-panel";

const TAB =
  "min-h-10 pointer-coarse:min-h-11 cursor-default rounded-md border border-border px-3 py-2 outline-offset-2 data-[selected]:bg-highlight data-[focus-visible]:outline-2 data-[focus-visible]:outline-focus";
const TEXT_KINDS: readonly TextKind[] = ["snippet", "signature", "variable", "group"];

function useTabWords(): Record<string, string> {
  const { t } = useLingui();
  return {
    snippet: t({ id: "composer.helpers.tab.snippet", message: "Snippets" }),
    signature: t({ id: "composer.helpers.tab.signature", message: "Signatures" }),
    variable: t({ id: "composer.helpers.tab.variable", message: "Variables" }),
    group: t({ id: "composer.helpers.tab.group", message: "Hashtags" }),
    template: t({ id: "composer.helpers.tab.template", message: "Templates" }),
    utm: t({ id: "composer.helpers.tab.utm", message: "UTM" }),
    mention: t({ id: "composer.helpers.tab.mention", message: "Mentions" }),
  };
}

export interface DrawerProps {
  workspace: string;
  /** The saved post on screen; a template made from it keeps its labels. */
  postId: string | undefined;
  /** Whether the member may add, change and delete saved text and start drafts. */
  canEdit: boolean;
  /** The post on screen, to save as a template; none while no channel is picked. */
  draft: Draft | null;
  /** The channels of the post whose provider can look accounts up. */
  lookupChannels: readonly LookupChannel[];
  onInsert: (text: string) => void;
  /** Add a UTM preset to the links of the text being edited. */
  onUtm: (preset: Preset) => void;
  onApplied: (made: Made) => void;
  /** A saved row changed, so a value the text is written with may have moved. */
  onChanged: () => void;
  onClose: () => void;
}

/** The saved text of the workspace in one place: insert it at the caret, change it, start a draft from a template. */
export function HelpersDrawer(props: DrawerProps) {
  const { t } = useLingui();
  const words = useTabWords();
  const [tab, setTab] = useState("snippet");
  return (
    <Dialog
      isOpen
      onOpenChange={(open) => !open && props.onClose()}
      title={<Trans id="composer.helpers.title">Saved text</Trans>}
    >
      <div data-testid="helpers-drawer" className="flex min-h-0 flex-col gap-4">
        <Tabs
          selectedKey={tab}
          onSelectionChange={(key) => setTab(String(key))}
          className="flex flex-col gap-4"
        >
          <TabList
            aria-label={t({ id: "composer.helpers.tabs", message: "Kinds of saved text" })}
            className="flex flex-wrap gap-2"
          >
            {[...TEXT_KINDS, "template", "utm", "mention"].map((id) => (
              <Tab key={id} id={id} data-testid={`helpers-tab-${id}`} className={TAB}>
                {words[id]}
              </Tab>
            ))}
          </TabList>
          {TEXT_KINDS.map((kind) => (
            <TabPanel key={kind} id={kind}>
              <TextPanel
                kind={kind}
                workspace={props.workspace}
                canEdit={props.canEdit}
                onInsert={props.onInsert}
                onChanged={props.onChanged}
              />
            </TabPanel>
          ))}
          <TabPanel id="template">
            <TemplatePanel
              workspace={props.workspace}
              postId={props.postId}
              canEdit={props.canEdit}
              draft={props.draft}
              onApplied={props.onApplied}
              onChanged={props.onChanged}
            />
          </TabPanel>
          <TabPanel id="utm">
            <UtmPanel workspace={props.workspace} onUse={props.onUtm} />
          </TabPanel>
          <TabPanel id="mention">
            <MentionPanel
              workspace={props.workspace}
              channels={props.lookupChannels}
              onInsert={props.onInsert}
            />
          </TabPanel>
        </Tabs>
        <Button data-testid="helpers-close" onPress={props.onClose}>
          <Trans id="composer.helpers.close">Close</Trans>
        </Button>
      </div>
    </Dialog>
  );
}
