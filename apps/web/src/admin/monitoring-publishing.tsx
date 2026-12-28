import { Trans, useLingui } from "@lingui/react/macro";
import type { ReactNode } from "react";
import { useFailureWords } from "../features/posts/post-labels";
import { usePauseReason } from "../features/posts/post-words";
import { formatDate } from "../i18n/i18n";
import { useFormatPrefs } from "../ui/localized";
import type { ByReason, Monitoring, Outcomes } from "./monitoring-answer";
import { Count, FigureTable, Missing, Section } from "./monitoring-figures";
import { useReadAt } from "./page-clock";
import { ProviderName, useNameOf } from "./provider-names";
import { VersionEnds } from "./version-ends";

type Publishing = Monitoring["publishing"];

const Network = () => <Trans id="admin.monitoring.col.network">Network</Trans>;

function NetworkCell({ id }: { id: string }) {
  return (
    <th scope="row" className="min-w-28 py-2 pe-3 text-start font-normal">
      <div className="max-w-80 break-words">
        <ProviderName id={id} />
      </div>
    </th>
  );
}

const ENDINGS = ["published", "partly_published", "failed", "missed", "recorded", "late"] as const;

/** The heading of the network and of each ending, so that every table of endings uses the same words. */
export function useEndingColumns() {
  return [
    ["network", <Network key="network" />],
    [
      "published",
      <Trans key="published" id="admin.monitoring.col.published">
        Published
      </Trans>,
    ],
    [
      "partly_published",
      <Trans key="partly" id="admin.monitoring.col.partly">
        Partly published
      </Trans>,
    ],
    [
      "failed",
      <Trans key="failed" id="admin.monitoring.col.failed">
        Failed
      </Trans>,
    ],
    [
      "missed",
      <Trans key="missed" id="admin.monitoring.col.missed">
        Missed
      </Trans>,
    ],
    [
      "recorded",
      <Trans key="recorded" id="admin.monitoring.col.recorded">
        Recorded by a person
      </Trans>,
    ],
    [
      "late",
      <Trans key="late" id="admin.monitoring.col.late">
        Sent late
      </Trans>,
    ],
  ] as const;
}

function PeriodRows({ name, rows }: { name: ReactNode; rows: Outcomes[] | null }) {
  const span = ENDINGS.length + 1;
  return (
    <tbody className="align-top">
      <tr>
        <th colSpan={span} scope="rowgroup" className="pt-3 text-start font-medium">
          {name}
        </th>
      </tr>
      {rows && rows.length > 0 ? null : (
        <tr className="border-b border-border">
          <td colSpan={span} className="py-2 whitespace-normal!">
            {rows === null ? (
              <Missing />
            ) : (
              <Trans id="admin.monitoring.none_finished_span">No post finished in this time.</Trans>
            )}
          </td>
        </tr>
      )}
      {rows?.map((row) => (
        <tr key={row.provider_id} className="border-b border-border">
          <NetworkCell id={row.provider_id} />
          {ENDINGS.map((ending) => (
            <td key={ending} className="py-2 pe-3">
              <Count value={row[ending]} />
            </td>
          ))}
        </tr>
      ))}
    </tbody>
  );
}

// One table for both spans, so that each ending has one heading and the two counts stand under each other.
function Endings({ day, week }: { day: Outcomes[] | null; week: Outcomes[] | null }) {
  const { t } = useLingui();
  const columns = useEndingColumns();
  const label = t({ id: "admin.monitoring.outcomes", message: "Posts that finished" });
  return (
    <FigureTable testId="published-scroll" label={label} columns={columns} figures grouped>
      <PeriodRows name={<Trans id="admin.monitoring.last_day">Last 24 hours</Trans>} rows={day} />
      <PeriodRows name={<Trans id="admin.monitoring.last_week">Last 7 days</Trans>} rows={week} />
    </FigureTable>
  );
}

function FailedWords({ reason }: { reason: string }) {
  // These posts have ended, so no word of theirs may promise another try.
  return <>{useFailureWords()(reason, true)}</>;
}

function PausedWords({ reason, provider }: { reason: string; provider: string }) {
  const words = usePauseReason(reason, useNameOf()(provider));
  return <>{words ?? <code dir="ltr">{reason}</code>}</>;
}

function Reasons(props: {
  testId: string;
  title: string;
  rows: ByReason[] | null;
  none: ReactNode;
  words: (row: ByReason & { reason: string }) => ReactNode;
}) {
  const { testId, title, rows, none, words } = props;
  const columns = [
    ["network", <Network key="network" />],
    [
      "reason",
      <Trans key="reason" id="admin.monitoring.col.reason">
        Reason
      </Trans>,
    ],
    [
      "total",
      <Trans key="total" id="admin.monitoring.col.posts">
        Posts
      </Trans>,
    ],
  ] as const;
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <h3 className="font-medium">{title}</h3>
      {rows === null ? <Missing /> : null}
      {rows?.length === 0 ? <p>{none}</p> : null}
      {rows && rows.length > 0 ? (
        <FigureTable testId={testId} label={title} columns={columns}>
          {rows.map((row) => (
            <tr key={`${row.provider_id}:${row.reason ?? ""}`} className="border-b border-border">
              <NetworkCell id={row.provider_id} />
              <td className="py-2 pe-3">
                {row.reason === null ? (
                  <Trans id="admin.monitoring.no_reason">No reason recorded</Trans>
                ) : (
                  words({ ...row, reason: row.reason })
                )}
              </td>
              <td className="py-2">
                <Count value={row.total} />
              </td>
            </tr>
          ))}
        </FigureTable>
      ) : null}
    </div>
  );
}

// The networks that name a day are listed one by one, and all that name none share one line.
function ApiVersions({ versions }: { versions: Publishing["api_versions"] }) {
  const { i18n } = useLingui();
  const prefs = useFormatPrefs();
  const nameOf = useNameOf();
  // The server's clock where the page holds it, so a wrong clock on this computer changes no count of days.
  const readAt = useReadAt();
  const now = readAt === null ? new Date() : new Date(readAt);
  const dated = versions.filter((one) => one.expires_on !== null);
  const undated = versions.filter((one) => one.expires_on === null).map((one) => nameOf(one.provider_id));
  const networks = new Intl.ListFormat(i18n.locale).format(undated);
  return (
    <div className="flex flex-wrap items-baseline gap-x-5 gap-y-1">
      <h3 className="font-medium">
        <Trans id="admin.monitoring.api_versions">End of each network's API version</Trans>
      </h3>
      {dated.map((one) => (
        <p key={one.provider_id}>
          <ProviderName id={one.provider_id} />:{" "}
          <time dateTime={one.expires_on ?? ""}>
            {formatDate(new Date(`${one.expires_on}T00:00:00Z`), prefs, "UTC")}
          </time>
          {one.expires_on === null ? null : (
            <span className="block text-sm">
              <VersionEnds endsOn={one.expires_on} now={now} />
            </span>
          )}
        </p>
      ))}
      {undated.length > 0 ? (
        <p>
          <Trans id="admin.monitoring.no_date">No date announced: {networks}</Trans>
        </p>
      ) : null}
    </div>
  );
}

function Outcome({ publishing }: { publishing: Publishing }) {
  if (publishing.week?.length === 0) {
    return (
      <p>
        <Trans id="admin.monitoring.none_finished">No post has finished in the last 7 days.</Trans>
      </p>
    );
  }
  return (
    <>
      <Endings day={publishing.day} week={publishing.week} />
      <p className="text-sm text-text-muted">
        <Trans id="admin.monitoring.counted_as_now">
          Each channel's copy of a post counts as it stands now: a failed post that is edited counts again
          when it ends.
        </Trans>
      </p>
    </>
  );
}

function Held({ publishing }: { publishing: Publishing }) {
  const { t } = useLingui();
  // Two empty lists need no heading each.
  if (publishing.reasons?.length === 0 && publishing.paused?.length === 0) {
    return (
      <p>
        <Trans id="admin.monitoring.none_failed_or_paused">
          No failure with a known reason in the last 7 days, and no post is paused.
        </Trans>
      </p>
    );
  }
  return (
    <div className="grid gap-5 md:grid-cols-2">
      <Reasons
        testId="reasons-scroll"
        title={t({
          id: "admin.monitoring.reasons",
          message: "Why posts failed (of the last 7 days, where the reason is known)",
        })}
        rows={publishing.reasons}
        none={<Trans id="admin.monitoring.no_failure">No failure with a known reason.</Trans>}
        words={(row) => <FailedWords reason={row.reason} />}
      />
      <Reasons
        testId="paused-scroll"
        title={t({ id: "admin.monitoring.paused", message: "Paused now" })}
        rows={publishing.paused}
        none={<Trans id="admin.monitoring.none_paused">No post is paused.</Trans>}
        words={(row) => <PausedWords reason={row.reason} provider={row.provider_id} />}
      />
    </div>
  );
}

export function PublishingSection({ publishing }: { publishing: Publishing }) {
  return (
    <Section
      id="publishing"
      title={<Trans id="admin.monitoring.publishing">Publishing</Trans>}
      asOf={publishing.as_of}
    >
      <Outcome publishing={publishing} />
      <Held publishing={publishing} />
      <ApiVersions versions={publishing.api_versions} />
    </Section>
  );
}
