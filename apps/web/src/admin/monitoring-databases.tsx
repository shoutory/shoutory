import { Trans } from "@lingui/react/macro";
import { DirText } from "../ui/dir-text";
import type { Database, Monitoring } from "./monitoring-answer";
import { Bytes, Count, Duration, type Fact, Facts, Missing, Section } from "./monitoring-figures";

const GRANT = "GRANT pg_read_all_stats TO shoutory_definer WITH INHERIT TRUE, SET FALSE;";

function Connections({ database }: { database: Database }) {
  const used = <Count value={database.connections_used} />;
  const most = <Count value={database.connections_max} />;
  const own = <Count value={database.connections_own} />;
  const other = <Count value={database.connections_other} />;
  return (
    <>
      {database.connections_about ? (
        <Trans id="admin.monitoring.connections_about">
          about {used} of {most}
        </Trans>
      ) : (
        <Trans id="admin.monitoring.connections_of">
          {used} of {most}
        </Trans>
      )}
      {database.connections_own === null ? null : (
        <span className="block font-normal text-text-muted">
          <Trans id="admin.monitoring.connections_split">
            Shoutory {own}, other programs {other}
          </Trans>
        </span>
      )}
    </>
  );
}

function Standbys({ standbys }: { standbys: Database["standbys"] }) {
  if (standbys === null) return <Missing />;
  if (standbys.length === 0) return <Trans id="admin.monitoring.no_standby">None</Trans>;
  return standbys.map((standby, index) => {
    const delay = <Duration seconds={standby.delay_seconds} />;
    return (
      // The server names no standby, so its place in the list is all that tells two apart.
      // biome-ignore lint/suspicious/noArrayIndexKey: the rows are replaced together and hold no state
      <span key={index} className="block">
        {standby.caught_up ? (
          <Trans id="admin.monitoring.caught_up">Caught up</Trans>
        ) : (
          <Trans id="admin.monitoring.behind">Behind by {delay}</Trans>
        )}
      </span>
    );
  });
}

function factsOf(database: Database): Fact[] {
  return [
    [
      "version",
      <Trans key="v" id="admin.monitoring.db_version">
        Version
      </Trans>,
      <DirText key="v" dir="ltr">
        {database.version}
      </DirText>,
    ],
    [
      "size",
      <Trans key="s" id="admin.monitoring.db_size">
        Size
      </Trans>,
      <Bytes key="s" value={database.size_bytes} />,
    ],
    [
      "connections",
      <Trans key="c" id="admin.monitoring.connections">
        Connections in use
      </Trans>,
      <Connections key="c" database={database} />,
    ],
    [
      "longest",
      <Trans key="l" id="admin.monitoring.longest">
        Longest open transaction
      </Trans>,
      <Duration key="l" seconds={database.longest_transaction_seconds} />,
    ],
    [
      "standbys",
      <Trans key="r" id="admin.monitoring.standbys">
        Standby copies
      </Trans>,
      <Standbys key="r" standbys={database.standbys} />,
    ],
  ];
}

function DatabaseBlock({ database }: { database: Database }) {
  return (
    <div className="flex flex-col gap-3">
      <h3 className="font-medium wrap-anywhere">
        <DirText>{database.name}</DirText>
      </h3>
      <Facts items={factsOf(database)} narrow />
      {database.connections_about ? (
        <div className="flex flex-col gap-2 text-sm">
          <p>
            <Trans id="admin.monitoring.grant">
              Some figures need the database's statistics permission. A database administrator gives it with
              this line:
            </Trans>
          </p>
          <pre dir="ltr" className="overflow-x-auto whitespace-pre-wrap wrap-anywhere">
            <code>{GRANT}</code>
          </pre>
        </div>
      ) : null}
    </div>
  );
}

export function DatabasesSection({ databases }: { databases: Monitoring["databases"] }) {
  return (
    <Section
      id="databases"
      title={<Trans id="admin.monitoring.databases">Databases</Trans>}
      asOf={databases.as_of}
    >
      {databases.list === null ? <Missing /> : null}
      {databases.list?.map((database) => (
        <DatabaseBlock key={database.name} database={database} />
      ))}
    </Section>
  );
}
