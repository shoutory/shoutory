import { Trans, useLingui } from "@lingui/react/macro";
import { useRef, useState } from "react";
import { z } from "zod";
import { useLoad } from "../account/use-load";
import { useStepUp } from "../auth/step-up";
import { request } from "../http/client";
import { changeCopy, Listed, useChange } from "../ui/change-actions";
import { type Column, DataTable } from "../ui/data-table";
import { DirText } from "../ui/dir-text";
import { EmptyState } from "../ui/empty-state";
import { ErrorPanel } from "../ui/error-panel";
import { PageHead } from "../ui/page-head";
import { Select } from "../ui/select";

const flagsSchema = z.array(
  z.object({
    key: z.string(),
    description: z.string(),
    owner: z.string(),
    remove_by: z.string(),
    default_on: z.boolean(),
    instance_override: z.boolean().nullable(),
    effective: z.boolean(),
  }),
);
type Flag = z.infer<typeof flagsSchema>[number];
const overridden = z.object({ key: z.string(), on: z.boolean().nullable() });

const BODY = { on: true, off: false, default: null } as const;
type Choice = keyof typeof BODY;
const choiceOf = (flag: Flag): Choice =>
  flag.instance_override === null ? "default" : flag.instance_override ? "on" : "off";

function OverrideCell({ flag, expired, refresh }: { flag: Flag; expired: boolean; refresh: () => void }) {
  const { t } = useLingui();
  const stepUp = useStepUp();
  const chosen = useRef<Choice>(choiceOf(flag));
  const change = useChange(async () => {
    const on = BODY[chosen.current];
    const path = `/api/v1/admin/flags/${flag.key}/override`;
    await stepUp(() => request(overridden, path, { method: "PUT", body: { on } }));
    refresh();
  });
  const { key } = flag;
  const label = t({ id: "admin.flags.override_of", message: `Override of ${key}` });
  const gone = t({ id: "admin.flags.gone", message: "Past its removal date; it cannot be changed." });
  const saving = t({ id: "admin.flags.saving", message: "Saving the override…" });
  const reason = expired ? gone : saving;
  const byDefault = flag.default_on
    ? t({ id: "admin.flags.default_on", message: "Default (on)" })
    : t({ id: "admin.flags.default_off", message: "Default (off)" });
  const options = [
    { value: "on", label: t({ id: "admin.flags.on", message: "On" }) },
    { value: "off", label: t({ id: "admin.flags.off", message: "Off" }) },
    { value: "default", label: byDefault },
  ];
  return (
    <>
      <Select
        hideLabel
        testId={`override-${key}`}
        label={label}
        value={choiceOf(flag)}
        options={options}
        unavailable={expired || change.pending}
        reason={reason}
        onChange={(next) => {
          chosen.current = next as Choice;
          void change.run();
        }}
      />
      {change.failure ? (
        <ErrorPanel focusOnMount error={change.failure} {...changeCopy(change.failure)} />
      ) : null}
    </>
  );
}

function RemoveBy({ date, expired }: { date: string; expired: boolean }) {
  return (
    <span data-testid="flag-remove-by">
      <DirText dir="ltr">{date}</DirText> (UTC)
      {expired ? (
        <>
          {" "}
          <strong data-testid="flag-expired">
            <Trans id="admin.flags.expired">Expired</Trans>
          </strong>
        </>
      ) : null}
    </span>
  );
}

function useFlagColumns(expired: (flag: Flag) => boolean, refresh: () => void): Column<Flag>[] {
  const { t } = useLingui();
  return [
    {
      id: "flag",
      header: t({ id: "admin.flags.col_flag", message: "Flag" }),
      rowHeader: true,
      cell: (flag) => (
        <div className="min-w-40 max-w-80 break-words">
          <DirText dir="ltr">{flag.key}</DirText>
          <p className="text-sm text-text-muted">{flag.description}</p>
        </div>
      ),
    },
    {
      id: "owner",
      header: t({ id: "admin.flags.col_owner", message: "Owner" }),
      cell: (flag) => (
        <span data-testid="flag-owner">
          <DirText dir="ltr">{flag.owner}</DirText>
        </span>
      ),
    },
    {
      id: "remove_by",
      header: t({ id: "admin.flags.col_remove_by", message: "Removal date" }),
      cell: (flag) => <RemoveBy date={flag.remove_by} expired={expired(flag)} />,
    },
    {
      id: "state",
      header: t({ id: "admin.flags.col_state", message: "State" }),
      cell: (flag) =>
        flag.effective ? <Trans id="admin.flags.on">On</Trans> : <Trans id="admin.flags.off">Off</Trans>,
    },
    {
      id: "override",
      header: t({ id: "admin.flags.col_override", message: "Override" }),
      cell: (flag) => <OverrideCell flag={flag} expired={expired(flag)} refresh={refresh} />,
    },
  ];
}

function FlagTable({ flags, refresh }: { flags: Flag[]; refresh: () => void }) {
  const { t } = useLingui();
  // The clock is read once when the table appears.
  const [today] = useState(() => new Date().toISOString().slice(0, 10));
  // The removal date is a UTC calendar date: a flag is expired from the day after it.
  const expired = (flag: Flag) => flag.remove_by < today;
  const columns = useFlagColumns(expired, refresh);
  return (
    <DataTable
      label={t({ id: "admin.flags.title", message: "Feature flags" })}
      testId="flags-scroll"
      rows={flags}
      rowId={(flag) => flag.key}
      rowProps={(flag) => ({
        "data-testid": `flag-${flag.key}`,
        "data-state": flag.effective ? "on" : "off",
        "data-expired": expired(flag) ? "true" : undefined,
        // Marked important, so that it also wins over the card's own background on a phone.
        className: expired(flag) ? "bg-attention-bg!" : undefined,
      })}
      columns={columns}
    />
  );
}

export function FlagsPage() {
  const { state, reload, refresh } = useLoad(flagsSchema, "/api/v1/admin/flags");
  return (
    <>
      <PageHead title={<Trans id="admin.flags.title">Feature flags</Trans>} />
      <Listed state={state} reload={reload} shape="table">
        {(flags) =>
          flags.length === 0 ? (
            <EmptyState kind="cleared" title={<Trans id="admin.flags.none">There is no flag</Trans>} />
          ) : (
            <FlagTable flags={flags} refresh={refresh} />
          )
        }
      </Listed>
    </>
  );
}
