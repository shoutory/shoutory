import { Trans, useLingui } from "@lingui/react/macro";
import { useState } from "react";
import { ApiError } from "../../http/client";
import { formatNumber } from "../../i18n/i18n";
import { Button } from "../../ui/button";
import { DirText } from "../../ui/dir-text";
import { ErrorPanel } from "../../ui/error-panel";
import { useFormatPrefs } from "../../ui/localized";
import { TextField } from "../../ui/text-field";
import { type DayAnswer, verifyRange } from "./audit-data";

const DAY_MS = 86_400_000;
const dayOf = (offset: number): string => new Date(Date.now() - offset * DAY_MS).toISOString().slice(0, 10);
const asFailure = (error: unknown): ApiError =>
  error instanceof ApiError ? error : new ApiError("invalid_response", 0, undefined, { cause: error });

function StateText({ answer }: { answer: DayAnswer }) {
  switch (answer.state) {
    case "verified":
      return <Trans id="audit.verify.verified">Verified against its signed head</Trans>;
    case "open":
      return <Trans id="audit.verify.open">Open, not yet signed</Trans>;
    case "unsigned":
      return <Trans id="audit.verify.unsigned">Unsigned: no signing key was set when the day closed</Trans>;
    case "empty":
      return <Trans id="audit.verify.empty">No entries</Trans>;
    case "broken":
      return (
        <Trans id="audit.verify.broken">
          Broken: the first bad row is <DirText dir="ltr">{answer.first_broken_id}</DirText>
        </Trans>
      );
    default:
      return <FailedState state={answer.state} />;
  }
}

// Each failing state says what is wrong and who can act: none of them can be put right from this page.
function FailedState({ state }: { state: string }) {
  switch (state) {
    case "rows_missing":
      return (
        <Trans id="audit.verify.rows_missing">
          The day has a signed head but no entries. Entries were removed: keep this result and ask your
          instance operator to restore them from a backup.
        </Trans>
      );
    case "head_missing":
      return (
        <Trans id="audit.verify.head_missing">
          The signed head of this day is missing. Ask your instance operator to restore it from a backup of
          the database or of the stored heads.
        </Trans>
      );
    case "signature_invalid":
      return (
        <Trans id="audit.verify.signature_invalid">
          The signature does not match the head, so the head or the entries were changed after signing. Keep
          this result and ask your instance operator to investigate.
        </Trans>
      );
    case "signature_missing":
      return (
        <Trans id="audit.verify.signature_missing">
          The head has no signature although a signed copy exists. Ask your instance operator to run the
          closing job again.
        </Trans>
      );
    case "key_unknown":
      return (
        <Trans id="audit.verify.key_unknown">
          The key that signed this day is not known to this instance. Ask your instance operator to add its
          public key.
        </Trans>
      );
    case "object_missing":
      return (
        <Trans id="audit.verify.object_missing">
          The copy kept outside the database is missing. The entries still match their signature; ask your
          instance operator to restore the copy from a backup of the storage.
        </Trans>
      );
    case "object_mismatch":
      return (
        <Trans id="audit.verify.object_mismatch">
          The copy kept outside the database differs from the head in the database. Keep this result and ask
          your instance operator to compare both.
        </Trans>
      );
    default:
      return (
        <Trans id="audit.verify.unknown">
          This day cannot be checked from this page. Keep this result and ask your instance operator to check
          the log.
        </Trans>
      );
  }
}

function Results({ days }: { days: DayAnswer[] }) {
  const { i18n } = useLingui();
  const prefs = useFormatPrefs();
  const broken = days.filter((answer) => answer.state === "broken").length;
  return (
    <>
      <p data-testid="audit-verify-count">
        {i18n._({
          id: "audit.verify.count",
          message:
            "{days, plural, one {{daysShown} day checked} other {{daysShown} days checked}}, {broken, plural, one {{brokenShown} broken} other {{brokenShown} broken}}",
          values: {
            days: days.length,
            daysShown: formatNumber(days.length, prefs),
            broken,
            brokenShown: formatNumber(broken, prefs),
          },
        })}
      </p>
      <ul data-testid="audit-verify-days" className="flex flex-col gap-1">
        {days.map((answer) => (
          <li key={answer.day} data-testid="audit-verify-day" data-day={answer.day} data-state={answer.state}>
            <span dir="ltr">{answer.day}</span> <StateText answer={answer} />
          </li>
        ))}
      </ul>
    </>
  );
}

/** Verifies a range of up to 31 UTC days; "verified" is only ever said of a day checked against a signed head. */
export function VerifyPanel({ ws }: { ws: string }) {
  const { t } = useLingui();
  const [range, setRange] = useState({ from: dayOf(7), to: dayOf(0) });
  const [state, setState] = useState<
    | { status: "idle" | "busy" }
    | { status: "done"; days: DayAnswer[] }
    | { status: "failed"; error: ApiError }
  >({ status: "idle" });
  const run = () => {
    setState({ status: "busy" });
    verifyRange(ws, range.from, range.to).then(
      (days) => setState({ status: "done", days }),
      (error: unknown) => setState({ status: "failed", error: asFailure(error) }),
    );
  };
  return (
    <section className="flex flex-col gap-3" data-testid="audit-verify">
      <h2 className="font-heading text-xl">
        <Trans id="audit.verify.title">Verify the log</Trans>
      </h2>
      <div className="flex flex-col items-start gap-3 sm:flex-row sm:flex-wrap sm:items-end">
        <TextField
          type="date"
          label={t({ id: "audit.verify.from", message: "From (UTC date)" })}
          value={range.from}
          onChange={(from) => setRange({ ...range, from })}
        />
        <TextField
          type="date"
          label={t({ id: "audit.verify.to", message: "To (UTC date)" })}
          value={range.to}
          onChange={(to) => setRange({ ...range, to })}
        />
        <Button data-testid="audit-verify-run" busy={state.status === "busy"} onPress={run}>
          <Trans id="audit.verify.run">Verify</Trans>
        </Button>
      </div>
      {state.status === "failed" ? (
        <ErrorPanel
          what={<Trans id="audit.verify.failed.what">We could not verify the log</Trans>}
          meaning={
            state.error.details?.reason === "range_too_long" ? (
              <Trans id="audit.verify.failed.meaning">Choose at most 31 days and try again.</Trans>
            ) : undefined
          }
          error={state.error}
        />
      ) : null}
      <div role="status" data-testid="audit-verify-status" className="flex flex-col gap-2">
        {state.status === "busy" ? <Trans id="audit.verify.busy">Checking the log…</Trans> : null}
        {state.status === "done" ? <Results days={state.days} /> : null}
      </div>
    </section>
  );
}
