import { plural } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import type { ReactNode } from "react";
import { readZone } from "../account/prefs";
import { formatNumber } from "../i18n/i18n";
import { DirText } from "../ui/dir-text";
import { LocalizedDateTime, useFormatPrefs } from "../ui/localized";
import { DismissServer } from "./dismiss-server";
import type { Server } from "./monitoring-answer";
import { Ago, Bytes, Count, Missing } from "./monitoring-figures";
import { OLD_SECONDS, useAge } from "./page-clock";

const shortIdOf = (id: string) => id.slice(-4);

function Role({ role }: { role: string }) {
  if (role === "api") return <Trans id="admin.monitoring.role.api">API</Trans>;
  if (role === "worker") return <Trans id="admin.monitoring.role.worker">Worker</Trans>;
  if (role === "all") return <Trans id="admin.monitoring.role.all">API and worker</Trans>;
  return <DirText dir="ltr">{role}</DirText>;
}

export function Processor({ used, allowed }: { used: number | null; allowed: number | null }) {
  if (used === null || allowed === null) return <Count value={used} />;
  const cores = <Count value={used} />;
  const limit = <Count value={allowed} />;
  return (
    <Trans id="admin.monitoring.cores_of">
      {cores} of {limit}
    </Trans>
  );
}

export function Memory({
  peak,
  limit,
  machine,
}: {
  peak: number | null;
  limit: number | null;
  machine: number | null;
}) {
  const used = <Bytes value={peak} />;
  if (peak === null) return used;
  if (limit !== null) {
    const ceiling = <Bytes value={limit} />;
    return (
      <Trans id="admin.monitoring.memory_of">
        {used} of {ceiling}
      </Trans>
    );
  }
  if (machine === null) return used;
  const whole = <Bytes value={machine} />;
  return (
    <Trans id="admin.monitoring.memory_of_machine">
      {used} of the machine's {whole}
    </Trans>
  );
}

function Storage({ free, total }: Server["storage"]) {
  if (free === null || total === null) return <Bytes value={free} />;
  const left = <Bytes value={free} />;
  const whole = <Bytes value={total} />;
  return (
    <Trans id="admin.monitoring.storage_of">
      {left} of {whole}
    </Trans>
  );
}

export function HourRequests({ totals }: { totals: Server["requests_hour"] }) {
  if (totals === null) return <Missing />;
  const failed = <Count value={totals.failed} />;
  const refused = <Count value={totals.refused} />;
  return (
    <>
      <Count value={totals.total} />
      <span className="block text-text-muted">
        <Trans id="admin.monitoring.failed_refused">
          failed {failed}, refused {refused}
        </Trans>
      </span>
    </>
  );
}

function Video({ role, ffmpeg }: { role: string; ffmpeg: string | null }) {
  if (ffmpeg !== null) return <DirText dir="ltr">{ffmpeg}</DirText>;
  if (role === "api") return <Trans id="admin.monitoring.video_unused">Not used</Trans>;
  return <Trans id="admin.monitoring.video_off">Video is off</Trans>;
}

function Warning({ children }: { children: ReactNode }) {
  return <strong className="block font-medium text-attention">{children}</strong>;
}

// The state stands second, so that it is in sight on a phone, where the figures scroll away.
function State(props: { server: Server; name: string; figuresOld: boolean; onGone: () => void }) {
  const { server, name, figuresOld, onGone } = props;
  const prefs = useFormatPrefs();
  const { t } = useLingui();
  const kills = server.kills_day ?? 0;
  const shown = formatNumber(kills, prefs);
  return (
    <div className="flex flex-col items-start gap-1">
      {server.state === "vanished" ? (
        <Warning>
          <Trans id="admin.monitoring.vanished">Stopped reporting</Trans>
        </Warning>
      ) : (
        <span>
          <Trans id="admin.monitoring.running">Running</Trans>
        </span>
      )}
      {server.state === "running" && figuresOld ? (
        <Warning>
          <Trans id="admin.monitoring.figures_old">Figures are old</Trans>
        </Warning>
      ) : null}
      {kills > 0 ? (
        <Warning>
          {t({
            id: "admin.monitoring.kills",
            message: plural(kills, {
              one: `Killed for memory ${shown} time in 24 hours`,
              other: `Killed for memory ${shown} times in 24 hours`,
            }),
          })}
        </Warning>
      ) : null}
      {server.state === "vanished" ? <DismissServer id={server.id} name={name} onGone={onGone} /> : null}
    </div>
  );
}

// A server's own name and version are text it chose, so each keeps its own direction and wraps.
export function ServerRow({ server, onGone }: { server: Server; onGone: () => void }) {
  const name = server.name ?? shortIdOf(server.id);
  const age = useAge();
  const figuresOld =
    server.figures_old || (server.figures_at !== null && age(server.figures_at) > OLD_SECONDS);
  // A server that stopped has only its last figures to show, however new they were then.
  const figure = figuresOld || server.state === "vanished" ? "py-2 pe-5 text-text-muted" : "py-2 pe-5";
  return (
    <tr className="border-b border-border">
      <th scope="row" className="min-w-40 py-2 pe-5 text-start font-normal">
        <span className="block max-w-80 font-medium break-words">
          <DirText>{name}</DirText>
        </span>
        <span className="block max-w-80 text-text-muted break-words">
          <Role role={server.role} /> · <DirText dir="ltr">{server.version ?? "?"}</DirText> ·{" "}
          <DirText dir="ltr">{shortIdOf(server.id)}</DirText>
        </span>
        {server.state === "running" ? (
          <span className="block text-text-muted">
            <Trans id="admin.monitoring.up_since">
              Up since <LocalizedDateTime value={new Date(server.started_at)} timeZone={readZone()} />
            </Trans>
          </span>
        ) : null}
      </th>
      <td className="min-w-36 py-2 pe-5 whitespace-normal!">
        <State server={server} name={name} figuresOld={figuresOld} onGone={onGone} />
      </td>
      <td className={figure}>
        <Processor {...server.cpu} />
      </td>
      <td className={figure}>
        <Memory {...server.memory} />
      </td>
      <td className={figure}>
        <Storage {...server.storage} />
      </td>
      <td className={figure}>
        <HourRequests totals={server.requests_hour} />
      </td>
      <td className={figure}>
        <Video role={server.role} ffmpeg={server.ffmpeg} />
      </td>
      <td className={figure}>
        <Ago seconds={age(server.seen_at)} />
      </td>
    </tr>
  );
}
