const CONTROL = "button, a[href], input, select, textarea, [tabindex]";
const DIALOG = '[role="dialog"], [role="alertdialog"]';

function focusOn(target: Element | null) {
  if (!(target instanceof HTMLElement) || !target.isConnected) return;
  // A list or a region takes focus only once it is given a place in the tab order's script side.
  if (!target.matches(CONTROL)) target.tabIndex = -1;
  target.focus();
}

function above(node: HTMLElement) {
  const found: HTMLElement[] = [];
  for (let at = node.parentElement; at; at = at.parentElement) found.push(at);
  return found;
}

/** Notes where the part stood while it is still there, and gives back the move to run once it has gone. */
function placeOf(node: HTMLElement) {
  const around = node.parentElement;
  const before = node.previousElementSibling;
  const siblings = [...(around?.children ?? [])];
  const at = siblings.indexOf(node);
  const ancestors = above(node);
  return () => {
    if (node.isConnected) return;
    const there = around?.children[at];
    // What took its place: something new, or for a row of a list the next row, which moved up into it.
    if (there && (node.tagName === "LI" || !siblings.includes(there)))
      focusOn(there.querySelector(CONTROL) ?? there);
    // The whole list may have gone with its last row, so the nearest part still on screen takes the focus.
    else focusOn(before?.isConnected ? before : (ancestors.find((one) => one.isConnected) ?? null));
  };
}

// A dialog closes and tries to give focus back to what opened it over the next frames, so this waits for that.
function afterDialog(move: () => void) {
  requestAnimationFrame(() =>
    requestAnimationFrame(() => {
      if (document.activeElement === document.body) move();
    }),
  );
}

/**
 * A ref for a part of the screen that may be taken away: a last "Show more", a row, a button another one replaces.
 * When it goes with the keyboard's focus in it, or with a dialog opened from it, focus moves to what took its place,
 * or else to what stood before it, so the keyboard is never dropped to the top of the page.
 */
export function keepPlace(node: HTMLElement | null) {
  if (!node) return undefined;
  let held = node.contains(document.activeElement);
  const entered = () => {
    held = true;
  };
  const left = (event: FocusEvent) => {
    const to = event.relatedTarget;
    if (to instanceof Element && !node.contains(to) && !to.closest(DIALOG)) held = false;
  };
  node.addEventListener("focusin", entered);
  node.addEventListener("focusout", left);
  return () => {
    node.removeEventListener("focusin", entered);
    node.removeEventListener("focusout", left);
    const active = document.activeElement;
    if (node.contains(active)) queueMicrotask(placeOf(node));
    else if (held && (active === document.body || active?.closest(DIALOG))) afterDialog(placeOf(node));
  };
}
