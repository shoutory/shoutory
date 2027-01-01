import { plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { Button } from "react-aria-components";
import { formatNumber } from "../i18n/i18n";
import { DirText } from "./dir-text";
import { Icon, type IconName } from "./icon";
import { useFormatPrefs } from "./localized";

export type Tone = "success" | "info" | "attention" | "danger" | "neutral";

// Full class names, so the stylesheet scan finds each one.
const TINTS: Record<Tone, string> = {
  success: "bg-success-bg",
  info: "bg-info-bg",
  attention: "bg-attention-bg",
  danger: "bg-danger-bg",
  neutral: "bg-neutral-bg",
};
const MARKS: Record<Tone, string> = {
  success: "text-success",
  info: "text-info",
  attention: "text-attention",
  danger: "text-danger",
  neutral: "text-neutral",
};
const SHAPE =
  "inline-flex min-h-6 max-w-full items-center gap-1 rounded-pill px-2 text-tag font-medium text-text";
const LABEL = `${SHAPE} border border-border-tag bg-surface`;
const FOCUS = "outline-offset-2 focus-visible:outline-2 focus-visible:outline-focus";
// A tag that does something answers the pointer.
const PRESSABLE = `${LABEL} transition-colors duration-100 data-[hovered]:bg-surface-2 pointer-coarse:min-h-11 ${FOCUS}`;
// A longer name may be cut, so it takes the keyboard, which shows it whole.
const LONG_NAME = 20;

type Marks = { readonly [data: `data-${string}`]: string | undefined };

/** A state: its tint, its own mark in its colour, and its words in the text's, so that colour never says it alone. */
export function StatusTag({
  tone,
  mark,
  children,
  ...marks
}: Marks & { tone: Tone; mark: IconName; children: ReactNode }) {
  return (
    <span {...marks} className={`${SHAPE} ${TINTS[tone]}`}>
      <span className={`flex ${MARKS[tone]} ${mark === "working" ? "animate-spin" : ""}`}>
        <Icon name={mark} size={16} />
      </span>
      {children}
    </span>
  );
}

/** A name that is not a state: a label, a campaign, a capability or a file's tag; a button where it does something. */
export function LabelTag({
  name,
  dot,
  onPress,
  children,
  "aria-label": said,
  ...marks
}: Marks & {
  name: string;
  /** The label's colour, as a dot before its name. */
  dot?: ReactNode;
  onPress?: () => void;
  /** What stands after the name, such as the button that takes it away. */
  children?: ReactNode;
  "aria-label"?: string;
}) {
  const long = name.length > LONG_NAME;
  if (onPress) {
    return (
      <Button
        {...marks}
        {...(said === undefined ? {} : { "aria-label": said })}
        onPress={onPress}
        className={`group ${PRESSABLE}`}
      >
        {dot}
        <span className="max-w-48 truncate group-focus-visible:max-w-none group-focus-visible:whitespace-normal">
          <DirText>{name}</DirText>
        </span>
      </Button>
    );
  }
  return (
    <span {...marks} className={LABEL}>
      {dot}
      <span
        className={`max-w-48 truncate ${long ? `focus:max-w-none focus:whitespace-normal ${FOCUS}` : ""}`}
        {...(long ? { title: name, tabIndex: 0 } : {})}
      >
        <DirText>{name}</DirText>
      </span>
      {children}
    </span>
  );
}

const SHOWN = 3;

/** Tags in a row: at most three, then a button that shows the rest. */
export function TagRow({
  tags,
  ...marks
}: Marks & { tags: readonly { readonly key: string; readonly tag: ReactNode }[] }) {
  const { t } = useLingui();
  const prefs = useFormatPrefs();
  const [all, setAll] = useState(false);
  const first = useRef<HTMLLIElement>(null);
  const rest = tags.length - SHOWN;
  // The button that held the focus goes, so the first tag it showed takes it.
  useEffect(() => {
    if (all) first.current?.focus();
  }, [all]);
  return (
    <ul {...marks} className="flex flex-wrap items-center gap-2">
      {(all ? tags : tags.slice(0, SHOWN)).map(({ key, tag }, at) => (
        <li key={key} ref={at === SHOWN ? first : undefined} tabIndex={at === SHOWN ? -1 : undefined}>
          {tag}
        </li>
      ))}
      {all || rest <= 0 ? null : (
        <li>
          <Button
            onPress={() => setAll(true)}
            aria-label={t({
              id: "ui.tags.more",
              message: plural(rest, { one: "Show 1 more", other: "Show # more" }),
            })}
            className={`${PRESSABLE} min-w-6 justify-center pointer-coarse:min-w-11`}
          >
            <bdi dir="ltr">+{formatNumber(rest, prefs)}</bdi>
          </Button>
        </li>
      )}
    </ul>
  );
}
