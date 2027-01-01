import type { LucideIcon } from "lucide-react";
import Archive from "lucide-react/icons/archive";
import BadgeCheck from "lucide-react/icons/badge-check";
import Bell from "lucide-react/icons/bell";
import Building2 from "lucide-react/icons/building-2";
import Calendar from "lucide-react/icons/calendar";
import ChevronLeft from "lucide-react/icons/chevron-left";
import ChevronRight from "lucide-react/icons/chevron-right";
import ChevronsUpDown from "lucide-react/icons/chevrons-up-down";
import CircleCheck from "lucide-react/icons/circle-check";
import CircleMinus from "lucide-react/icons/circle-minus";
import CirclePause from "lucide-react/icons/circle-pause";
import CircleQuestionMark from "lucide-react/icons/circle-question-mark";
import CircleX from "lucide-react/icons/circle-x";
import Clock from "lucide-react/icons/clock";
import Ellipsis from "lucide-react/icons/ellipsis";
import Hourglass from "lucide-react/icons/hourglass";
import House from "lucide-react/icons/house";
import Image from "lucide-react/icons/image";
import Inbox from "lucide-react/icons/inbox";
import Layers from "lucide-react/icons/layers";
import Lightbulb from "lucide-react/icons/lightbulb";
import LoaderCircle from "lucide-react/icons/loader-circle";
import Megaphone from "lucide-react/icons/megaphone";
import Menu from "lucide-react/icons/menu";
import Newspaper from "lucide-react/icons/newspaper";
import PencilLine from "lucide-react/icons/pencil-line";
import Radio from "lucide-react/icons/radio";
import SearchX from "lucide-react/icons/search-x";
import Settings from "lucide-react/icons/settings";
import Share2 from "lucide-react/icons/share-2";
import SquarePen from "lucide-react/icons/square-pen";
import Trash2 from "lucide-react/icons/trash-2";
import TriangleAlert from "lucide-react/icons/triangle-alert";
import Users from "lucide-react/icons/users";

interface Drawn {
  readonly glyph: LucideIcon;
  /** It points along the reading direction, so it is mirrored right to left: the rest are the same in both. */
  readonly turns?: true;
}

const named = <Name extends string>(icons: Record<Name, Drawn>) => icons;

// Each icon of the app under what it means, one meaning to an icon, and one import for each so that only these are
// built in.
const ICONS = named({
  home: { glyph: House },
  calendar: { glyph: Calendar },
  write: { glyph: SquarePen },
  posts: { glyph: Newspaper },
  queues: { glyph: Layers },
  campaigns: { glyph: Megaphone },
  media: { glyph: Image },
  ideas: { glyph: Lightbulb },
  clients: { glyph: Building2 },
  approvals: { glyph: BadgeCheck },
  share: { glyph: Share2 },
  channels: { glyph: Radio },
  members: { glyph: Users },
  settings: { glyph: Settings },
  more: { glyph: Ellipsis },
  menu: { glyph: Menu },
  switch: { glyph: ChevronsUpDown },
  notifications: { glyph: Bell },
  done: { glyph: CircleCheck },
  scheduled: { glyph: Clock },
  waiting: { glyph: Hourglass },
  working: { glyph: LoaderCircle },
  paused: { glyph: CirclePause },
  attention: { glyph: TriangleAlert },
  failed: { glyph: CircleX },
  draft: { glyph: PencilLine },
  archived: { glyph: Archive },
  removed: { glyph: Trash2 },
  unknown: { glyph: CircleQuestionMark },
  off: { glyph: CircleMinus },
  empty: { glyph: Inbox },
  "nothing-found": { glyph: SearchX },
  previous: { glyph: ChevronLeft, turns: true },
  next: { glyph: ChevronRight, turns: true },
});

export type IconName = keyof typeof ICONS;

export const ICON_NAMES = Object.keys(ICONS) as IconName[];

/** 20 px in the menu and buttons, 16 in tags, 24 in empty states, in the colour of its words. It is never read out. */
export function Icon({ name, size = 20 }: { name: IconName; size?: 16 | 20 | 24 }) {
  const { glyph: Glyph, turns } = ICONS[name];
  return (
    <Glyph
      aria-hidden="true"
      data-icon={name}
      size={size}
      className={`shrink-0 ${turns ? "rtl:-scale-x-100" : ""}`}
    />
  );
}
