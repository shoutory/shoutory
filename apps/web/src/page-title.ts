import type { MessageDescriptor } from "@lingui/core";
import { useLingui } from "@lingui/react";
import { useEffect, useRef, useSyncExternalStore } from "react";
import { type UIMatch, useLocation, useNavigationType } from "react-router";

export interface PageHandle {
  title: MessageDescriptor | ((matches: UIMatch[]) => MessageDescriptor);
}

const SITE = "Shoutory";

// The name a title ends with: the product's own, or the agency's on a page its client reads. Text only, so a name with
// markup in it is shown as it is written.
let siteName: string | null = null;
const watchers = new Set<() => void>();
export function setSiteName(next: string | null): void {
  siteName = next;
  for (const watcher of watchers) watcher();
}
const watchSite = (watcher: () => void) => {
  watchers.add(watcher);
  return () => void watchers.delete(watcher);
};

export function usePageTitleAndFocus(title: MessageDescriptor | undefined): void {
  const { i18n } = useLingui();
  const { pathname } = useLocation();
  const navigationType = useNavigationType();
  const previous = useRef<string | null>(null);
  const owed = useRef(false);
  const site = useSyncExternalStore(watchSite, () => siteName ?? SITE);
  // Worded here, in render, so a change of language changes it.
  const name = title ? i18n._(title) : null;

  useEffect(() => {
    document.title = name ? `${name} - ${site}` : site;
  }, [name, site]);

  useEffect(() => {
    // A page that mounts after a navigation (the error page replaces the root element) is a new page too; one that
    // mounts on the first load (a "POP" with nothing before it) is not.
    const changed = previous.current === null ? navigationType === "PUSH" : previous.current !== pathname;
    // A page that only forwards, as the start address does, draws nothing to take the focus: it is owed to the page
    // the forward leads to, and goes to its main area.
    const forwarded = changed && owed.current && navigationType === "REPLACE";
    if (changed) owed.current = false;
    if (forwarded) focusFirst("#main");
    else if (changed && navigationType !== "REPLACE") owed.current = !focusFirst("h1", "#main");
    previous.current = pathname;
  }, [pathname, navigationType]);
}

function focusFirst(...selectors: readonly string[]): boolean {
  for (const selector of selectors) {
    const target = document.querySelector<HTMLElement>(selector);
    if (target) {
      target.tabIndex = -1;
      target.focus();
      return true;
    }
  }
  return false;
}
