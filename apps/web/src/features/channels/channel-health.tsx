import { Trans, useLingui } from "@lingui/react/macro";
import { z } from "zod";
import { readZone } from "../../account/prefs";
import { useLoad } from "../../account/use-load";
import { formatNumber, tagOf } from "../../i18n/i18n";
import { DirText } from "../../ui/dir-text";
import { ErrorPanel } from "../../ui/error-panel";
import { LoadingStatus } from "../../ui/loading-status";
import { LocalizedDateTime, useFormatPrefs } from "../../ui/localized";
import { CapabilityChips, dateOf, useWords } from "./channel-facts";

// What the channel's own screen adds to the row: what the provider offered at the last check, how much of each quota is
// used in its window, and the latest operations. Each part says "not available" when its source gave nothing, never a
// zero.
export const detailSchema = z.object({
  snapshot: z
    .object({
      api_version: z.string(),
      sunset_at: z.string().nullable(),
      capabilities: z.array(z.string()),
      observed_at: z.string(),
    })
    .nullable(),
  operations: z.array(
    z.object({
      id: z.string(),
      kind: z.string(),
      state: z.string(),
      updated_at: z.string(),
      excerpt: z.string().nullish(),
    }),
  ),
  quotas: z
    .array(
      z.object({
        name: z.string(),
        capacity: z.number().int(),
        window_seconds: z.number().int(),
        used: z.number().int(),
      }),
    )
    .nullable(),
  link_renewed_at: z.string().nullable().default(null),
});
type Detail = z.infer<typeof detailSchema>;

function useOutcomeWords() {
  const { t } = useLingui();
  const groups = {
    working: ["pending", "claimed", "processing", "dispatching", "provider_accepted", "retry_wait"],
    paused: ["paused"],
    held: ["blocked_reconnect"],
    unconfirmed: [
      "unknown_external_state",
      "needs_human",
      "unverified",
      "reconciling",
      "superseded_after_unknown_outcome",
    ],
    done: ["published"],
    stopped: ["failed", "missed", "cancelled"],
  };
  const words = {
    working: t({ id: "channels.detail.op.working", message: "In progress" }),
    paused: t({ id: "channels.detail.op.paused", message: "Paused" }),
    held: t({ id: "channels.detail.op.held", message: "Held or being checked" }),
    unconfirmed: t({ id: "channels.detail.op.unconfirmed", message: "Not confirmed yet" }),
    done: t({ id: "channels.detail.op.done", message: "Published" }),
    stopped: t({ id: "channels.detail.op.stopped", message: "Did not go out" }),
  };
  const byKind: Record<string, Partial<typeof words>> = {
    edit: {
      done: t({ id: "channels.detail.op.changed", message: "Changed" }),
      stopped: t({ id: "channels.detail.op.not_changed", message: "Not changed" }),
    },
    delete: {
      done: t({ id: "channels.detail.op.deleted", message: "Deleted" }),
      stopped: t({ id: "channels.detail.op.not_deleted", message: "Not deleted" }),
    },
  };
  return (state: string, kind: string): string => {
    const found = (Object.keys(groups) as (keyof typeof groups)[]).find((name) =>
      groups[name].includes(state),
    );
    if (found === undefined) return t({ id: "channels.detail.op.unknown", message: "Unknown" });
    return byKind[kind]?.[found] ?? words[found];
  };
}

function useKindWord() {
  const { t } = useLingui();
  const words = new Map([
    ["publish", t({ id: "channels.detail.op.kind.publish", message: "Publish" })],
    ["edit", t({ id: "channels.detail.op.kind.edit", message: "Edit" })],
    ["delete", t({ id: "channels.detail.op.kind.delete", message: "Delete" })],
    ["reply", t({ id: "channels.detail.op.kind.reply", message: "Reply" })],
  ]);
  return (kind: string) => words.get(kind) ?? t({ id: "channels.detail.op.unknown", message: "Unknown" });
}

function windowOf(seconds: number, locale: string): string {
  const [unit, size] =
    seconds % 3600 === 0
      ? (["hour", 3600] as const)
      : seconds % 60 === 0
        ? (["minute", 60] as const)
        : (["second", 1] as const);
  return new Intl.NumberFormat(locale, { style: "unit", unit, unitDisplay: "long" }).format(seconds / size);
}

function Snapshot({ snapshot, zone }: { snapshot: NonNullable<Detail["snapshot"]>; zone: string }) {
  const words = useWords();
  const sunset = dateOf(snapshot.sunset_at);
  return (
    <section data-testid="detail-snapshot" className="flex flex-col gap-2">
      <h2 className="font-heading text-xl">
        <Trans id="channels.detail.snapshot">What this channel offered at the last check</Trans>
      </h2>
      <span className="text-sm text-text-muted">
        <Trans id="channels.detail.snapshot.seen">
          Seen <LocalizedDateTime value={new Date(snapshot.observed_at)} timeZone={zone} />
        </Trans>
      </span>
      <CapabilityChips capabilities={snapshot.capabilities} words={words} />
      {sunset === null ? null : (
        <p role="note" data-testid="detail-sunset">
          <Trans id="channels.detail.sunset">
            The version of the provider's interface in use ends on{" "}
            <LocalizedDateTime value={sunset} timeZone="UTC" />. Posting keeps working until then.
          </Trans>
        </p>
      )}
    </section>
  );
}

function Quotas({ quotas }: { quotas: NonNullable<Detail["quotas"]> }) {
  const prefs = useFormatPrefs();
  const { t } = useLingui();
  if (quotas.length === 0) return null;
  return (
    <section data-testid="detail-quotas" className="flex flex-col gap-2">
      <h2 className="font-heading text-xl">
        <Trans id="channels.detail.quota">Use of the provider's limits</Trans>
      </h2>
      <ul className="flex flex-col gap-2">
        {quotas.map((quota) => (
          <li key={quota.name} className="flex flex-col gap-1">
            <span>
              <DirText dir="ltr">{quota.name}</DirText>
              {": "}
              {t({
                id: "channels.detail.quota.used",
                message: `${formatNumber(quota.used, prefs)} of ${formatNumber(quota.capacity, prefs)} in ${windowOf(quota.window_seconds, tagOf(prefs))}`,
              })}
            </span>
            <progress
              value={Math.min(quota.used, quota.capacity)}
              max={quota.capacity}
              aria-label={quota.name}
              className="w-full max-w-sm"
            />
          </li>
        ))}
      </ul>
    </section>
  );
}

function Renewed({ at, zone }: { at: string; zone: string }) {
  return (
    <p data-testid="detail-renewed">
      <Trans id="channels.detail.link_renewed">
        A client's connect link renewed this connection on{" "}
        <LocalizedDateTime value={new Date(at)} timeZone={zone} />.
      </Trans>
    </p>
  );
}

interface ActivityProps {
  operations: Detail["operations"];
  renewedAt: string | null;
  zone: string;
}

function Operations({ operations, renewedAt, zone }: ActivityProps) {
  const { t } = useLingui();
  const outcome = useOutcomeWords();
  const kind = useKindWord();
  return (
    <section data-testid="detail-operations" className="flex flex-col gap-2">
      <h2 className="font-heading text-xl">
        <Trans id="channels.detail.operations">Recent activity</Trans>
      </h2>
      {renewedAt === null ? null : <Renewed at={renewedAt} zone={zone} />}
      {operations.length === 0 ? (
        <p className="text-text-muted">
          <Trans id="channels.detail.operations.none">Nothing was sent through this channel yet.</Trans>
        </p>
      ) : (
        <section
          className="relative overflow-x-auto"
          // biome-ignore lint/a11y/noNoninteractiveTabindex: the labelled region must be reachable to scroll it
          tabIndex={0}
          aria-label={t({ id: "channels.detail.operations", message: "Recent activity" })}
          data-testid="channel-operations-scroll"
        >
          <table
            aria-label={t({ id: "channels.detail.operations", message: "Recent activity" })}
            className="w-full text-start"
          >
            <thead>
              <tr>
                <th scope="col" className="pe-5 text-start">
                  <Trans id="channels.detail.operations.col_when">When</Trans>
                </th>
                <th scope="col" className="pe-5 text-start">
                  <Trans id="channels.detail.operations.col_kind">What</Trans>
                </th>
                <th scope="col" className="text-start">
                  <Trans id="channels.detail.operations.col_outcome">Outcome</Trans>
                </th>
              </tr>
            </thead>
            <tbody>
              {operations.map((one) => (
                <tr key={one.id} data-testid="detail-operation" data-state={one.state}>
                  <td className="py-2 pe-5 whitespace-nowrap">
                    <LocalizedDateTime value={new Date(one.updated_at)} timeZone={zone} />
                    {one.excerpt ? (
                      <p dir="auto" className="line-clamp-2 max-w-80 break-words text-text-muted">
                        {one.excerpt}
                      </p>
                    ) : null}
                  </td>
                  <td className="py-2 pe-5">{kind(one.kind)}</td>
                  <td className="py-2">{outcome(one.state, one.kind)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}
    </section>
  );
}

/** The read of the channel's health detail; the screen starts it with the row so both end under one placeholder. */
export const useChannelHealth = (base: string) => useLoad(detailSchema, `${base}/detail`);

/** The channel screen's health detail. */
export function ChannelHealth({ load }: { load: ReturnType<typeof useChannelHealth> }) {
  const zone = readZone();
  const { state } = load;
  if (state.status === "loading") {
    return (
      <LoadingStatus
        shape="rows"
        label={<Trans id="channels.detail.health.loading">Loading the channel's activity</Trans>}
        retry={load.reload}
      />
    );
  }
  if (state.status === "failed") {
    return (
      <ErrorPanel
        error={state.error}
        what={
          <Trans id="channels.detail.health.failed.what">We could not load this channel's activity</Trans>
        }
        onRetry={load.reload}
      />
    );
  }
  const { snapshot, quotas, operations, link_renewed_at: renewedAt } = state.data;
  return (
    <div data-testid="detail-health" className="flex flex-col gap-5">
      {snapshot === null ? (
        <p data-testid="detail-snapshot-none" className="text-text-muted">
          <Trans id="channels.detail.snapshot.none">
            Not available: this channel has not been checked yet.
          </Trans>
        </p>
      ) : (
        <Snapshot snapshot={snapshot} zone={zone} />
      )}
      {quotas === null ? (
        <p data-testid="detail-withdrawn" role="note">
          <Trans id="channels.detail.withdrawn">
            This type of channel is no longer offered. Its limits and use are not available.
          </Trans>
        </p>
      ) : (
        <Quotas quotas={quotas} />
      )}
      <Operations operations={operations} renewedAt={renewedAt} zone={zone} />
    </div>
  );
}
