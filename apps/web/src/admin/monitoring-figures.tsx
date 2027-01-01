import { Trans } from "@lingui/react/macro";
import type { ReactNode, Ref } from "react";
import { readZone } from "../account/prefs";
import { formatDate, formatNumber } from "../i18n/i18n";
import { DirText } from "../ui/dir-text";
import { LocalizedDateTime, useFormatPrefs } from "../ui/localized";
import { formatAgo, formatBytes, formatDuration } from "./figure-format";
import { OLD_SECONDS, useAge, useReadAt } from "./page-clock";

// A block read this close to the page's own answer needs no time of its own.
const SAME_READ_MS = 60_000;
// Fewer seconds than this are not worth counting.
const JUST_NOW_SECONDS = 5;

/** How long since something was heard. */
export function Ago({ seconds }: { seconds: number }) {
  const prefs = useFormatPrefs();
  if (seconds < JUST_NOW_SECONDS) return <Trans id="admin.monitoring.just_now">just now</Trans>;
  return <DirText>{formatAgo(seconds, prefs)}</DirText>;
}

export const Missing = () => <Trans id="admin.not_available">Not available</Trans>;

type Read = number | null;

function Figure({ value, say }: { value: Read; say: (value: number) => string }) {
  return value === null ? <Missing /> : <DirText>{say(value)}</DirText>;
}

export function Count({ value }: { value: Read }) {
  const prefs = useFormatPrefs();
  return <Figure value={value} say={(n) => formatNumber(n, prefs, { maximumFractionDigits: 2 })} />;
}

export function Bytes({ value }: { value: Read }) {
  const prefs = useFormatPrefs();
  return <Figure value={value} say={(n) => formatBytes(n, prefs)} />;
}

export function Duration({ seconds }: { seconds: Read }) {
  const prefs = useFormatPrefs();
  return <Figure value={seconds} say={(n) => formatDuration(n, prefs)} />;
}

const TIME: Intl.DateTimeFormatOptions = {
  hour: "numeric",
  minute: "2-digit",
  second: "2-digit",
  timeZoneName: "short",
};

// An old figure is said to be old, with its whole date, so that yesterday's never reads as this morning's.
export function Stamp({ at, old }: { at: string | null; old: boolean }) {
  const prefs = useFormatPrefs();
  if (at === null) return <Missing />;
  if (old) {
    return (
      <strong className="font-medium">
        <Trans id="admin.monitoring.old_as_of">
          Old, as of <LocalizedDateTime value={new Date(at)} timeZone={readZone()} />
        </Trans>
      </strong>
    );
  }
  const time = formatDate(new Date(at), prefs, readZone(), TIME);
  return (
    <Trans id="admin.monitoring.as_of">
      As of <time dateTime={at}>{time}</time>
    </Trans>
  );
}

/** When the answer on the page was read, said once for every block that was read with it. */
export function ReadAt({ at }: { at: string }) {
  const age = useAge();
  return (
    <p className="text-sm text-text-muted">
      <Stamp at={at} old={age(at) > OLD_SECONDS} />
    </p>
  );
}

/** One block of the page: its heading, as of when it holds where that differs, and grey once that is long past. */
export function Section(props: {
  id: string;
  title: ReactNode;
  asOf: string | null;
  headingRef?: Ref<HTMLHeadingElement>;
  /** A block's whole news in one short line, said beside its heading. */
  summary?: ReactNode;
  children: ReactNode;
}) {
  const age = useAge();
  const readAt = useReadAt();
  const old = props.asOf !== null && age(props.asOf) > OLD_SECONDS;
  const apart =
    props.asOf === null ||
    readAt === null ||
    Math.abs(Date.parse(readAt) - Date.parse(props.asOf)) > SAME_READ_MS;
  const heading = `monitoring-${props.id}-title`;
  return (
    <section
      data-testid={`monitoring-${props.id}`}
      aria-labelledby={heading}
      className="flex min-w-0 flex-col gap-3"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-x-5">
        <div className="flex flex-wrap items-baseline gap-x-5">
          <h2 id={heading} ref={props.headingRef} tabIndex={-1} className="font-heading text-xl">
            {props.title}
          </h2>
          {props.summary ? <p className={old ? "text-text-muted" : undefined}>{props.summary}</p> : null}
        </div>
        {old || apart ? (
          <span className="text-sm text-text-muted">
            <Stamp at={props.asOf} old={old} />
          </span>
        ) : null}
      </div>
      <div className={old ? "flex flex-col gap-3 text-text-muted" : "flex flex-col gap-3"}>
        {props.children}
      </div>
    </section>
  );
}

export type Fact = readonly [key: string, label: ReactNode, value: ReactNode];

export function Facts({ items, narrow }: { items: readonly Fact[]; narrow?: boolean }) {
  const columns = narrow
    ? "gap-x-4 sm:grid-cols-[repeat(auto-fill,minmax(6.75rem,1fr))]"
    : "gap-x-5 sm:grid-cols-[repeat(auto-fill,minmax(8.5rem,1fr))]";
  return (
    <dl className={`grid grid-cols-2 gap-y-3 ${columns}`}>
      {items.map(([key, label, value]) => (
        <div key={key} className="min-w-0">
          <dt className="text-sm text-text-muted">{label}</dt>
          <dd className="font-medium wrap-anywhere">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

/** A table that scrolls inside its own region where the screen is narrower than it, by keyboard too. */
export function FigureTable(props: {
  /** Names the region that may be wider than the screen. */
  testId: string;
  label: string;
  columns: readonly (readonly [key: string, title: ReactNode])[];
  children: ReactNode;
  foot?: ReactNode;
  /** The cells hold short figures, which the region scrolls to rather than break apart. */
  figures?: boolean;
  /** The children are the table's bodies themselves, one for each group of rows. */
  grouped?: boolean;
}) {
  const cells = props.figures ? " [&_td]:whitespace-nowrap" : "";
  return (
    // biome-ignore lint/a11y/useSemanticElements: a region with a tab stop, so a keyboard can scroll a wide table
    <div
      role="region"
      data-testid={props.testId}
      aria-label={props.label}
      className="relative overflow-x-auto"
      // biome-ignore lint/a11y/noNoninteractiveTabindex: a scroll container must be focusable to scroll by keyboard
      tabIndex={0}
    >
      <table aria-label={props.label} className={`w-full text-start text-md tabular-nums${cells}`}>
        <thead>
          <tr className="border-b border-border">
            {props.columns.map(([key, title]) => (
              <th
                key={key}
                scope="col"
                className="pe-3 pb-2 text-start text-sm font-semibold text-text-muted"
              >
                {title}
              </th>
            ))}
          </tr>
        </thead>
        {props.grouped ? props.children : <tbody className="align-top">{props.children}</tbody>}
        {props.foot}
      </table>
    </div>
  );
}
