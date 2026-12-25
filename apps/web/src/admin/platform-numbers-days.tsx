import { Trans, useLingui } from "@lingui/react/macro";
import { formatDate } from "../i18n/i18n";
import { useFormatPrefs } from "../ui/localized";
import { Count, FigureTable } from "./monitoring-figures";
import type { Day } from "./platform-numbers-answer";
import { Block } from "./platform-numbers-blocks";

const Swatch = ({ tone }: { tone: string }) => (
  <span aria-hidden="true" className={`me-1 inline-block size-2 ${tone}`} />
);

// Drawn for the eye alone: both numbers stand in cells of the same row.
function Bar({ day, most }: { day: Day; most: number }) {
  const parts = [
    ["published", "bg-success", day.published],
    ["failed", "bg-danger", day.failed],
  ] as const;
  return (
    <div aria-hidden="true" className="flex h-3 min-w-24 gap-0.5">
      {parts.map(([key, tone, total]) =>
        total > 0 ? (
          <span key={key} className={tone} style={{ inlineSize: `${(total / most) * 100}%` }} />
        ) : null,
      )}
    </div>
  );
}

function useColumns() {
  return [
    [
      "day",
      <Trans key="day" id="admin.numbers.col.day">
        Day (UTC)
      </Trans>,
    ],
    [
      "published",
      <span key="published">
        <Swatch tone="bg-success" />
        <Trans id="admin.monitoring.col.published">Published</Trans>
      </span>,
    ],
    [
      "failed",
      <span key="failed">
        <Swatch tone="bg-danger" />
        <Trans id="admin.monitoring.col.failed">Failed</Trans>
      </span>,
    ],
    [
      "bar",
      <span key="bar" className="sr-only">
        <Trans id="admin.numbers.col.bar">Chart</Trans>
      </span>,
    ],
  ] as const;
}

/** Published and failed of each UTC day. The time shown reaches part of the first one, and the last is not over. */
export function Days({ days }: { days: readonly Day[] }) {
  const { t } = useLingui();
  const prefs = useFormatPrefs();
  const columns = useColumns();
  const most = Math.max(1, ...days.map((day) => day.published + day.failed));
  const title = t({ id: "admin.numbers.by_day", message: "By day" });
  return (
    <Block name="days-block" title={title}>
      <FigureTable testId="numbers-days" label={title} columns={columns} figures>
        {days.map((day, index) => (
          <tr key={day.day} className="border-b border-border">
            <th scope="row" className="py-1 pe-3 text-start font-normal">
              <time dateTime={day.day}>{formatDate(new Date(`${day.day}T00:00:00Z`), prefs, "UTC")}</time>
              {index === 0 ? (
                <span className="block text-text-muted">
                  <Trans id="admin.numbers.part_day">Part of the day</Trans>
                </span>
              ) : null}
              {index === days.length - 1 ? (
                <span className="block text-text-muted">
                  <Trans id="admin.numbers.so_far_today">So far today</Trans>
                </span>
              ) : null}
            </th>
            <td className="py-1 pe-3">
              <Count value={day.published} />
            </td>
            <td className="py-1 pe-3">
              <Count value={day.failed} />
            </td>
            <td className="w-2/5 py-1">
              <Bar day={day} most={most} />
            </td>
          </tr>
        ))}
      </FigureTable>
    </Block>
  );
}
