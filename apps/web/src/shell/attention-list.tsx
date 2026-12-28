import { Trans, useLingui } from "@lingui/react/macro";
import { useEffect } from "react";
import { Link } from "react-router";
import { z } from "zod";
import { useLoad } from "../account/use-load";
import { shellCopy } from "../auth/auth-copy";
import { formatDate, formatNumber } from "../i18n/i18n";
import { DirText } from "../ui/dir-text";
import { ErrorPanel } from "../ui/error-panel";
import { LoadingStatus } from "../ui/loading-status";
import { LocalizedDateTime, useFormatPrefs } from "../ui/localized";

const MAX_ITEMS = 50;
const words = z.object({ en: z.string(), ar: z.string() });
const schema = z.object({
  items: z.array(
    z.object({
      event: z.string(),
      message: words,
      next_step: words,
      fix: z.string(),
      subject: z.object({ kind: z.string(), id: z.string(), name: z.string() }),
      at: z.string().nullable(),
      zone: z.string().nullable(),
    }),
  ),
});
type Item = z.infer<typeof schema>["items"][number];

const fixPath = (ws: string, item: Item) =>
  item.fix === "posts" && item.subject.kind === "post"
    ? `/w/${ws}/posts/${item.subject.id}`
    : `/w/${ws}/${item.fix}`;

const DAY = /^\d{4}-\d{2}-\d{2}$/;

// A calendar day is shown in the zone it belongs to, an instant in the reader's; both name that zone.
function When({ item }: { item: Item }) {
  const prefs = useFormatPrefs();
  if (item.at === null) return null;
  if (DAY.test(item.at)) {
    const day = formatDate(new Date(`${item.at}T12:00:00Z`), prefs, "UTC");
    return (
      <time dateTime={item.at}>
        {day} <DirText dir="ltr">({item.zone ?? "UTC"})</DirText>
      </time>
    );
  }
  return <LocalizedDateTime value={new Date(item.at)} />;
}

function Items({ ws, items, locale }: { ws: string; items: Item[]; locale: "en" | "ar" }) {
  const max = formatNumber(MAX_ITEMS, useFormatPrefs());
  return (
    <>
      <ul className="flex flex-col gap-3">
        {items.map((item) => (
          <li key={`${item.event}:${item.subject.id}:${item.at ?? ""}`} className="flex flex-col gap-1">
            <span>{item.message[locale]}</span>
            <DirText>{item.subject.name}</DirText>
            <When item={item} />
            <Link
              to={fixPath(ws, item)}
              className="inline-flex min-h-6 pointer-coarse:min-h-11 items-center text-link underline"
            >
              {item.next_step[locale]}
            </Link>
          </li>
        ))}
      </ul>
      {items.length >= MAX_ITEMS ? (
        <p className="text-sm text-text-muted">
          <Trans id="shell.attention.cut">Showing the first {max}.</Trans>
        </p>
      ) : null}
    </>
  );
}

// What needs a person in this workspace, from the server's fixed rules. Nothing is said as all-clear before the
// server has answered.
export function AttentionList({ ws, onAnswered }: { ws: string; onAnswered: (ws: string) => void }) {
  const { i18n } = useLingui();
  const { state, reload } = useLoad(schema, `/api/v1/workspaces/${ws}/attention`);
  const answered = state.status !== "loading";
  useEffect(() => {
    if (answered) onAnswered(ws);
  }, [answered, onAnswered, ws]);
  const locale = i18n.locale === "ar" ? "ar" : "en";
  return (
    <section data-testid="attention-list" className="flex flex-col gap-3">
      <h2 className="font-heading text-lg">
        <Trans id="shell.attention.title">Needs your attention</Trans>
      </h2>
      {/* The body holds the height of the common answer (one or two lines) while loading and after, so the content below does not move when the answer arrives. */}
      <div className={state.status === "loading" ? "h-12 overflow-hidden" : "min-h-12"}>
        {state.status === "loading" ? (
          <LoadingStatus shape="rows" label={<Trans id="system.loading">Loading</Trans>} retry={reload} />
        ) : null}
        {state.status === "failed" ? (
          <ErrorPanel error={state.error} onRetry={reload} {...shellCopy("link", state.error)} />
        ) : null}
        {state.status === "done" && state.data.items.length === 0 ? (
          <p>
            <Trans id="shell.attention.empty">Nothing needs you right now.</Trans>
          </p>
        ) : null}
        {state.status === "done" && state.data.items.length > 0 ? (
          <Items ws={ws} items={state.data.items} locale={locale} />
        ) : null}
      </div>
    </section>
  );
}
