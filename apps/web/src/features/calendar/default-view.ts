import { VIEWS, type View } from "./query-range";

const isView = (value: string | null | undefined): value is View => VIEWS.some((view) => view === value);

/** The width under which the list is the first view, so a 320 px screen never needs a sideways scroll. */
const NARROW_PX = 360;
const MOBILE_PX = 768;

/** The view to open: the address's, then the list under 360 px, then the stored one, then week or day by width. */
export function defaultView(choice: { url: string | null; stored: string | null; width: number }): View {
  if (isView(choice.url)) return choice.url;
  if (choice.width < NARROW_PX) return "list";
  if (isView(choice.stored)) return choice.stored;
  return choice.width < MOBILE_PX ? "day" : "week";
}
