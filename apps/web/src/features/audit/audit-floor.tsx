import { Trans, useLingui } from "@lingui/react/macro";
import { useEffect, useState } from "react";
import { useStepUp } from "../../auth/step-up";
import { ApiError } from "../../http/client";
import { Button } from "../../ui/button";
import { ErrorPanel } from "../../ui/error-panel";
import { Select } from "../../ui/select";
import { readFloor, saveFloor } from "./audit-data";

const asFailure = (error: unknown): ApiError =>
  error instanceof ApiError ? error : new ApiError("invalid_response", 0, undefined, { cause: error });

const YEARS = [12, 24, 36, 48, 60, 72, 84];

function Preview({ months, saved }: { months: number; saved: number }) {
  if (months === saved) return null;
  return (
    <p data-testid="audit-floor-preview" role="status">
      {months > saved ? (
        <Trans id="audit.floor.preview_higher">
          Once saved, every workspace keeps its entries for at least {months} months; a workspace set lower is
          raised to it.
        </Trans>
      ) : (
        <Trans id="audit.floor.preview_lower">
          Once saved, a workspace may keep its entries for as little as {months} months; entries older than a
          workspace's own window are hidden.
        </Trans>
      )}
    </p>
  );
}

/** The shortest window any workspace of the organization may keep its log for; only an owner changes it, with a step-up. */
export function FloorPanel({ org }: { org: string }) {
  const { t } = useLingui();
  const stepUp = useStepUp();
  const [saved, setSaved] = useState<number | null>(null);
  const [choice, setChoice] = useState("12");
  const [failed, setFailed] = useState<ApiError | null>(null);
  useEffect(() => {
    readFloor(org).then(
      (found) => {
        setSaved(found.floor_months);
        setChoice(String(found.floor_months));
      },
      (error: unknown) => setFailed(asFailure(error)),
    );
  }, [org]);
  const save = () => {
    setFailed(null);
    stepUp(() => saveFloor(org, Number(choice)))
      .then(() => readFloor(org).then((found) => setSaved(found.floor_months)))
      .catch((error: unknown) => setFailed(asFailure(error)));
  };
  return (
    <section className="flex flex-col gap-3" data-testid="audit-floor">
      <h2 className="font-heading text-xl">
        <Trans id="audit.floor.title">Retention floor</Trans>
      </h2>
      <p className="min-h-6">
        {saved === null ? null : (
          <Trans id="audit.floor.current">
            Every workspace of this organization keeps its entries for at least {saved} months.
          </Trans>
        )}
      </p>
      {failed ? (
        <ErrorPanel
          what={<Trans id="audit.floor.failed.what">We could not change the retention floor</Trans>}
          meaning={<Trans id="audit.floor.failed.meaning">Nothing was changed. Try again.</Trans>}
          error={failed}
        />
      ) : null}
      <div className="flex flex-wrap items-end gap-3">
        <Select
          testId="audit-floor-choice"
          label={t({ id: "audit.floor.label", message: "Keep every workspace's entries for at least" })}
          value={choice}
          onChange={setChoice}
          options={YEARS.map((months) => ({
            value: String(months),
            label: t({ id: "audit.retention.option", message: `${months / 12} years` }),
          }))}
        />
        <Button data-testid="audit-floor-save" onPress={save}>
          <Trans id="audit.floor.save">Save</Trans>
        </Button>
      </div>
      {saved === null ? null : <Preview months={Number(choice)} saved={saved} />}
    </section>
  );
}
