import { Trans, useLingui } from "@lingui/react/macro";
import { useSearchParams } from "react-router";
import type { ZodType } from "zod";
import { useLoad } from "../account/use-load";
import { request } from "../http/client";
import { Listed } from "../settings/member-actions";
import { Select } from "../ui/select";
import { Stamp } from "./monitoring-figures";
import { type PlatformNumbers, platformNumbersSchema } from "./platform-numbers-answer";
import { Days } from "./platform-numbers-days";
import { Breakdowns, Posts } from "./platform-numbers-posts";
import { FirstPost, Made, Organizations, Present } from "./platform-numbers-present";
import { ProviderNames } from "./provider-names";

const SPANS = ["7", "30", "all"] as const;
type Span = (typeof SPANS)[number];
const spanOf = (value: string | null): Span => SPANS.find((span) => span === value) ?? "7";

function SpanChoice({ value, onChange }: { value: Span; onChange: (span: string) => void }) {
  const { t } = useLingui();
  return (
    <Select
      testId="numbers-window"
      label={t({ id: "admin.numbers.window", message: "Time shown" })}
      value={value}
      onChange={onChange}
      options={[
        { value: "7", label: t({ id: "admin.monitoring.last_week", message: "Last 7 days" }) },
        { value: "30", label: t({ id: "admin.numbers.last_30", message: "Last 30 days" }) },
        { value: "all", label: t({ id: "admin.numbers.since_start", message: "Since the start" }) },
      ]}
    />
  );
}

function Answer({ numbers }: { numbers: PlatformNumbers }) {
  return (
    <>
      <p className="text-sm text-text-muted">
        <Stamp at={numbers.as_of} old={false} />
      </p>
      <Posts numbers={numbers} />
      <Organizations organizations={numbers.organizations} />
      <Present numbers={numbers} />
      <Made numbers={numbers} />
      <FirstPost first={numbers.first_post} />
      {numbers.has_endings ? (
        <>
          <Breakdowns numbers={numbers} />
          {numbers.by_day ? <Days days={numbers.by_day} /> : null}
        </>
      ) : null}
    </>
  );
}

// The time since the start takes the database longest, 20 s on a large install: it is waited for longer than other
// reads, and while it is on its way no second one starts.
const SINCE_START_MS = 60_000;
let sinceStart: Promise<PlatformNumbers> | null = null;

function readNumbers(schema: ZodType<PlatformNumbers>, path: string) {
  if (!path.endsWith("window=all")) return request(schema, path);
  sinceStart ??= request(schema, path, { timeoutMs: SINCE_START_MS }).finally(() => {
    sinceStart = null;
  });
  return sinceStart;
}

// Read once, when opened: these are totals to look at, not a thing to watch.
function Numbers({ span }: { span: Span }) {
  const path = `/api/v1/admin/platform-numbers?window=${span}`;
  const { state, reload } = useLoad(platformNumbersSchema, path, 0, readNumbers);
  return (
    <Listed state={state} reload={reload} shape="table">
      {(numbers) => <Answer numbers={numbers} />}
    </Listed>
  );
}

export function PlatformNumbersPage() {
  const [params, setParams] = useSearchParams();
  const span = spanOf(params.get("window"));
  return (
    <div className="flex max-w-[80rem] flex-col gap-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <h1 className="font-heading text-2xl">
          <Trans id="admin.numbers.title">Platform numbers</Trans>
        </h1>
        <SpanChoice value={span} onChange={(next) => setParams({ window: next }, { replace: true })} />
      </div>
      <ProviderNames>
        <Numbers key={span} span={span} />
      </ProviderNames>
    </div>
  );
}
