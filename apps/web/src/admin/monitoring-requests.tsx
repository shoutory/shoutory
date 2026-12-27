import { Trans, useLingui } from "@lingui/react/macro";
import type { ReactNode } from "react";
import { formatNumber } from "../i18n/i18n";
import { DirText } from "../ui/dir-text";
import { useFormatPrefs } from "../ui/localized";
import type { Monitoring, Span } from "./monitoring-answer";
import { Count, FigureTable, Section } from "./monitoring-figures";

function ResponseTime({ p95 }: { p95: NonNullable<Span>["p95"] }) {
  const prefs = useFormatPrefs();
  if (p95 === null) return <Trans id="admin.monitoring.no_requests">No requests</Trans>;
  const time = (
    <DirText>
      {formatNumber(p95.ms, prefs, { style: "unit", unit: "millisecond", unitDisplay: "short" })}
    </DirText>
  );
  return p95.over ? (
    <Trans id="admin.monitoring.over">over {time}</Trans>
  ) : (
    <Trans id="admin.monitoring.within">within {time}</Trans>
  );
}

function SpanRow({ name, span }: { name: ReactNode; span: Span }) {
  return (
    <tr className="border-b border-border">
      <th scope="row" className="py-2 pe-5 text-start font-normal">
        {name}
      </th>
      {span === null ? (
        <td colSpan={4} className="py-2 whitespace-normal!">
          <Trans id="admin.monitoring.no_report">Not available: no server reported in this time</Trans>
        </td>
      ) : (
        <>
          <td className="py-2 pe-5">
            <Count value={span.total} />
          </td>
          <td className="py-2 pe-5">
            <Count value={span.failed} />
          </td>
          <td className="py-2 pe-5">
            <Count value={span.refused} />
          </td>
          <td className="py-2">
            <ResponseTime p95={span.p95} />
          </td>
        </>
      )}
    </tr>
  );
}

export function RequestsSection({ requests }: { requests: Monitoring["requests"] }) {
  const { t } = useLingui();
  const columns = [
    [
      "span",
      <Trans key="span" id="admin.monitoring.col.span">
        Time
      </Trans>,
    ],
    [
      "total",
      <Trans key="total" id="admin.monitoring.col.total">
        Requests
      </Trans>,
    ],
    [
      "failed",
      <Trans key="failed" id="admin.monitoring.col.failed_requests">
        Failed in the server
      </Trans>,
    ],
    [
      "refused",
      <Trans key="refused" id="admin.monitoring.col.refused">
        Refused
      </Trans>,
    ],
    [
      "p95",
      <Trans key="p95" id="admin.monitoring.col.p95">
        95 in 100 answered
      </Trans>,
    ],
  ] as const;
  return (
    <Section
      id="requests"
      title={<Trans id="admin.monitoring.requests">Requests</Trans>}
      asOf={requests.as_of}
    >
      <FigureTable
        testId="requests-scroll"
        figures
        label={t({ id: "admin.monitoring.requests", message: "Requests" })}
        columns={columns}
      >
        <SpanRow name={<Trans id="admin.monitoring.last_hour">Last hour</Trans>} span={requests.last_hour} />
        <SpanRow
          name={<Trans id="admin.monitoring.last_day">Last 24 hours</Trans>}
          span={requests.last_day}
        />
      </FigureTable>
      <p className="text-sm text-text-muted">
        <Trans id="admin.monitoring.requests_counted">
          Counts every server that reported in this time, stopped ones too.
        </Trans>
      </p>
    </Section>
  );
}
