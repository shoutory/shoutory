import { Trans, useLingui } from "@lingui/react/macro";
import { useEffect, useState } from "react";
import { useStepUp } from "../../auth/step-up";
import { ApiError } from "../../http/client";
import { Button } from "../../ui/button";
import { ErrorPanel } from "../../ui/error-panel";
import { Select } from "../../ui/select";
import { type Retention, readRetention, saveRetention } from "./audit-data";

const asFailure = (error: unknown): ApiError =>
  error instanceof ApiError ? error : new ApiError("invalid_response", 0, undefined, { cause: error });

const YEARS = [12, 24, 36, 48, 60, 72, 84];

// What saving the chosen value would do, said before it is saved; nothing while the choice is the saved value.
function Preview({ months, saved }: { months: number; saved: number }) {
  if (months === saved) return null;
  return (
    <p data-testid="audit-retention-preview" role="status">
      {months < saved ? (
        <Trans id="audit.retention.preview_shorter">
          Entries older than {months} months will be hidden as soon as you save, and their storage is removed
          later.
        </Trans>
      ) : (
        <Trans id="audit.retention.preview_longer">
          Entries up to {months} months old will be kept. Entries already past the saved window stay hidden.
        </Trans>
      )}
    </p>
  );
}

/** The window this workspace keeps its log for; a change shows its effect first and asks for a recent step-up. */
export function RetentionPanel({ ws }: { ws: string }) {
  const { t } = useLingui();
  const stepUp = useStepUp();
  const [current, setCurrent] = useState<Retention | null>(null);
  const [choice, setChoice] = useState("24");
  const [failed, setFailed] = useState<ApiError | null>(null);
  useEffect(() => {
    readRetention(ws).then(
      (found) => {
        setCurrent(found);
        setChoice(String(found.months));
      },
      (error: unknown) => setFailed(asFailure(error)),
    );
  }, [ws]);
  const save = () =>
    stepUp(() => saveRetention(ws, Number(choice)))
      .then(() => readRetention(ws).then(setCurrent))
      .catch((error: unknown) => setFailed(asFailure(error)));
  const options = YEARS.filter((months) => months >= (current?.floor_months ?? 12)).map((months) => ({
    value: String(months),
    label: t({ id: "audit.retention.option", message: `${months / 12} years` }),
  }));
  return (
    <section className="flex flex-col gap-3" data-testid="audit-retention">
      <h2 className="font-heading text-xl">
        <Trans id="audit.retention.title">Retention</Trans>
      </h2>
      {current ? (
        <p>
          <Trans id="audit.retention.effect">
            Entries older than {current.effective_months} months are hidden by policy until their storage is
            removed. Your organization requires at least {current.floor_months} months.
          </Trans>
        </p>
      ) : null}
      {failed ? (
        <ErrorPanel
          what={<Trans id="audit.retention.failed.what">We could not change the retention</Trans>}
          meaning={<Trans id="audit.retention.failed.meaning">Nothing was changed. Try again.</Trans>}
          error={failed}
        />
      ) : null}
      <div className="flex flex-col items-start gap-3 sm:flex-row sm:flex-wrap sm:items-end">
        <Select
          testId="audit-retention-choice"
          label={t({ id: "audit.retention.label", message: "Keep entries for" })}
          value={choice}
          onChange={setChoice}
          options={options}
        />
        <Button data-testid="audit-retention-save" onPress={() => void save()}>
          <Trans id="audit.retention.save">Save</Trans>
        </Button>
      </div>
      {current ? <Preview months={Number(choice)} saved={current.months} /> : null}
    </section>
  );
}
