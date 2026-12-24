import { act } from "react";

// A pointer with a size and a pressure: one without is read as a screen reader's, not a mouse's.
const MOUSE = {
  bubbles: true,
  cancelable: true,
  composed: true,
  button: 0,
  detail: 1,
  pointerType: "mouse",
  pointerId: 1,
  width: 1,
  height: 1,
  pressure: 0.5,
};

/** The button goes down on `element`, as a mouse does it. */
export const mouseDown = (element: Element) =>
  act(async () => {
    element.dispatchEvent(new PointerEvent("pointerdown", MOUSE));
    element.dispatchEvent(new MouseEvent("mousedown", MOUSE));
  });

/** The button comes up on `element`, and the click follows. */
export const mouseUp = (element: Element) =>
  act(async () => {
    element.dispatchEvent(new PointerEvent("pointerup", MOUSE));
    element.dispatchEvent(new MouseEvent("mouseup", MOUSE));
    element.dispatchEvent(new MouseEvent("click", MOUSE));
  });
