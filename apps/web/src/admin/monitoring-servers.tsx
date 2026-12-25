import { Trans, useLingui } from "@lingui/react/macro";
import { useRef } from "react";
import { useAttention } from "../shell/attention";
import type { Monitoring } from "./monitoring-answer";
import { FigureTable, Missing, Section } from "./monitoring-figures";
import { HourRequests, Memory, Processor, ServerRow } from "./monitoring-server-row";

// The most the server lists.
const MOST = 200;

type Copies = Monitoring["copies"];

function useColumns() {
  return [
    [
      "server",
      <Trans key="server" id="admin.monitoring.col.server">
        Server
      </Trans>,
    ],
    [
      "state",
      <Trans key="state" id="admin.monitoring.col.state">
        State
      </Trans>,
    ],
    [
      "cpu",
      <Trans key="cpu" id="admin.monitoring.col.cpu">
        Cores in use
      </Trans>,
    ],
    [
      "memory",
      <Trans key="memory" id="admin.monitoring.col.memory">
        Peak memory
      </Trans>,
    ],
    [
      "storage",
      <Trans key="storage" id="admin.monitoring.col.storage">
        Free storage
      </Trans>,
    ],
    [
      "requests",
      <Trans key="requests" id="admin.monitoring.col.requests">
        Requests, last hour
      </Trans>,
    ],
    [
      "video",
      <Trans key="video" id="admin.monitoring.col.video">
        Video tool
      </Trans>,
    ],
    [
      "heard",
      <Trans key="heard" id="admin.monitoring.col.heard">
        Last heard
      </Trans>,
    ],
  ] as const;
}

// Storage is not summed, since servers may share one; nor is the processor limit, since they may share a machine.
function Totals({ total }: { total: NonNullable<Copies["total"]> }) {
  return (
    <tfoot className="align-top font-medium">
      <tr>
        <th scope="row" className="py-2 pe-5 text-start">
          <Trans id="admin.monitoring.all_servers">All running servers</Trans>
        </th>
        <td />
        <td className="py-2 pe-5">
          <Processor used={total.cpu_used} allowed={null} />
        </td>
        <td className="py-2 pe-5">
          <Memory peak={total.memory_peak} limit={total.memory_limit} machine={null} />
        </td>
        <td />
        <td className="py-2 pe-5">
          <HourRequests totals={total.requests_hour} />
        </td>
        <td />
        <td />
      </tr>
    </tfoot>
  );
}

function ServerTable(props: {
  list: NonNullable<Copies["list"]>;
  total: Copies["total"];
  onGone: () => void;
}) {
  const { list, total, onGone } = props;
  const { t } = useLingui();
  const columns = useColumns();
  const running = list.filter((server) => server.state === "running").length;
  return (
    <FigureTable
      testId="servers-scroll"
      figures
      label={t({ id: "admin.monitoring.servers", message: "Servers" })}
      columns={columns}
      foot={running > 1 && total ? <Totals total={total} /> : null}
    >
      {list.map((server) => (
        <ServerRow key={server.id} server={server} onGone={onGone} />
      ))}
    </FigureTable>
  );
}

function Notes({ copies }: { copies: Copies }) {
  const { i18n } = useLingui();
  const versions = copies.versions ?? [];
  // In the sentence's own direction: a list held left to right would put the joining word on the wrong side.
  const listed = new Intl.ListFormat(i18n.locale, { type: "unit" }).format(versions);
  return (
    <>
      {versions.length > 1 ? (
        <p className="text-sm">
          <Trans id="admin.monitoring.versions">The servers run different versions: {listed}.</Trans>
        </p>
      ) : null}
      {(copies.list?.length ?? 0) >= MOST ? (
        <p className="text-sm">
          <Trans id="admin.monitoring.servers_full">
            These are the first 200 servers; there may be more that are not listed.
          </Trans>
        </p>
      ) : null}
    </>
  );
}

export function ServersSection({ copies, onGone }: { copies: Copies; onGone: () => void }) {
  const heading = useRef<HTMLHeadingElement>(null);
  const attention = useAttention();
  // The pressed button leaves with its row, so focus goes to the heading of the list it was in.
  const gone = () => {
    heading.current?.focus();
    attention.again();
    onGone();
  };
  const { list } = copies;
  return (
    <Section
      id="servers"
      title={<Trans id="admin.monitoring.servers">Servers</Trans>}
      asOf={copies.as_of}
      headingRef={heading}
    >
      {list === null ? (
        <p>
          <Missing />
        </p>
      ) : null}
      {list?.length === 0 ? (
        <p>
          <Trans id="admin.monitoring.no_server">No server has reported yet.</Trans>
        </p>
      ) : null}
      {list && list.length > 0 ? <ServerTable list={list} total={copies.total} onGone={gone} /> : null}
      <Notes copies={copies} />
    </Section>
  );
}
