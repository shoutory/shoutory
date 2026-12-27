import { Trans, useLingui } from "@lingui/react/macro";
import type { ReactNode } from "react";
import { formatNumber } from "../i18n/i18n";
import { DirText } from "../ui/dir-text";
import { useFormatPrefs } from "../ui/localized";
import { Count, type Fact, Facts, FigureTable, Missing } from "./monitoring-figures";
import { useEndingColumns } from "./monitoring-publishing";
import type { Ended, PlatformNumbers } from "./platform-numbers-answer";
import { Block } from "./platform-numbers-blocks";
import { ProviderName } from "./provider-names";

const ENDINGS = ["published", "partly_published", "failed", "missed", "recorded"] as const;

// Rounded down, so that 9,999 of 10,000 never reads as every one.
function Rate({ value }: { value: number | null }) {
  const prefs = useFormatPrefs();
  if (value === null) return <Missing />;
  const down = Math.floor(value * 1000) / 1000;
  return <DirText>{formatNumber(down, prefs, { style: "percent", maximumFractionDigits: 1 })}</DirText>;
}

const SuccessRate = () => <Trans id="admin.numbers.success_rate">Success rate</Trans>;

// The endings' own headings, so that this page and the monitoring page name each ending with the same word.
function useColumns(first: ReactNode) {
  const headings = new Map<string, ReactNode>(useEndingColumns());
  return [
    ["first", first],
    ...ENDINGS.map((ending) => [ending, headings.get(ending)] as const),
    ["rate", <SuccessRate key="rate" />],
  ] as const;
}

function Totals({ posts }: { posts: Ended }) {
  const headings = new Map<string, ReactNode>(useEndingColumns());
  const facts: Fact[] = ENDINGS.map((ending) => [
    ending,
    headings.get(ending),
    <Count key={ending} value={posts[ending]} />,
  ]);
  facts.push(["rate", <SuccessRate key="rate" />, <Rate key="rate" value={posts.success_rate} />]);
  return (
    <>
      <Facts items={facts} />
      <p className="text-sm text-text-muted">
        <Trans id="admin.numbers.counted">
          Each channel's copy of a post counts once, as it stands now. The success rate is published out of
          published, partly published and failed.
        </Trans>
      </p>
    </>
  );
}

/** The totals of every post that finished in the time shown; an install where none ever has says that. */
export function Posts({ numbers }: { numbers: PlatformNumbers }) {
  return (
    <Block name="posts" title={<Trans id="admin.numbers.posts">Posts that finished</Trans>}>
      {numbers.has_endings ? (
        <Totals posts={numbers.posts} />
      ) : (
        <p>
          <Trans id="admin.numbers.nothing_yet">
            Nothing published yet. Figures of posts appear here once the first post has finished.
          </Trans>
        </p>
      )}
    </Block>
  );
}

interface Row extends Ended {
  readonly key: string;
  readonly name: ReactNode;
}

function Breakdown(props: { name: string; title: string; first: ReactNode; rows: Row[] }) {
  const columns = useColumns(props.first);
  return (
    <Block name={`${props.name}-block`} title={props.title}>
      {props.rows.length === 0 ? (
        <p>
          <Trans id="admin.monitoring.none_finished_span">No post finished in this time.</Trans>
        </p>
      ) : (
        <FigureTable testId={`numbers-${props.name}`} label={props.title} columns={columns} figures>
          {props.rows.map((row) => (
            <tr key={row.key} className="border-b border-border">
              <th scope="row" className="min-w-28 py-2 pe-3 text-start font-normal">
                <div className="max-w-80 break-words">{row.name}</div>
              </th>
              {ENDINGS.map((ending) => (
                <td key={ending} className="py-2 pe-3">
                  <Count value={row[ending]} />
                </td>
              ))}
              <td className="py-2">
                <Rate value={row.success_rate} />
              </td>
            </tr>
          ))}
        </FigureTable>
      )}
    </Block>
  );
}

function useOriginNames(): Record<PlatformNumbers["by_origin"][number]["origin"], string> {
  const { t } = useLingui();
  return {
    app: t({ id: "admin.numbers.origin.app", message: "App" }),
    api: t({ id: "admin.numbers.origin.api", message: "API and connected apps" }),
    agents: t({ id: "admin.numbers.origin.agents", message: "Agents" }),
    imports: t({ id: "admin.numbers.origin.imports", message: "Imports" }),
    automatic: t({ id: "admin.numbers.origin.automatic", message: "Automatic" }),
  };
}

export function Breakdowns({ numbers }: { numbers: PlatformNumbers }) {
  const { t } = useLingui();
  const origins = useOriginNames();
  return (
    <div className="grid items-start gap-5 xl:grid-cols-2">
      <Breakdown
        name="networks"
        title={t({ id: "admin.numbers.by_network", message: "By network" })}
        first={<Trans id="admin.monitoring.col.network">Network</Trans>}
        rows={numbers.by_network.map((row) => ({
          ...row,
          key: row.provider_id,
          name: <ProviderName id={row.provider_id} />,
        }))}
      />
      <Breakdown
        name="origins"
        title={t({ id: "admin.numbers.by_origin", message: "By where the post was made" })}
        first={<Trans id="admin.numbers.col.origin">Made in</Trans>}
        rows={numbers.by_origin.map((row) => ({ ...row, key: row.origin, name: origins[row.origin] }))}
      />
    </div>
  );
}
