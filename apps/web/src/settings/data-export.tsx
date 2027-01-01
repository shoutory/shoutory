import { Trans } from "@lingui/react/macro";
import { useEffect, useState } from "react";
import { useParams } from "react-router";
import { type ZodType, z } from "zod";
import { useLoad } from "../account/use-load";
import { useStepUp } from "../auth/step-up";
import { keyedPost, request } from "../http/client";
import { useCan } from "../shell/shell-data";
import { Button } from "../ui/button";
import { changeCopy, Listed, useChange } from "../ui/change-actions";
import { EmptyState } from "../ui/empty-state";
import { ErrorPanel } from "../ui/error-panel";
import { LocalizedDateTime, LocalizedNumber } from "../ui/localized";

const exportsSchema = z.array(
  z.object({
    id: z.string(),
    state: z.enum(["queued", "generating", "ready", "failed", "expired"]),
    reason: z.string().nullable(),
    byte_size: z.number().nullable(),
    created_at: z.string(),
    expires_at: z.string(),
  }),
);
type Row = z.infer<typeof exportsSchema>[number];
const made = z.object({ id: z.string() });
const manifest = z.object({
  files: z.array(z.object({ table: z.string().regex(/^[a-z0-9_]{1,64}$/) })),
  // The route of each medium is the app's own, never an address the manifest could point elsewhere.
  media: z
    .array(
      z.object({
        asset_id: z.uuid().or(z.string().regex(/^[\w-]{1,64}$/)),
        path: z.string().regex(/^\/api\/v1\/workspaces\/[\w-]+\/data-exports\/[\w-]+\/assets\/[\w-]+$/),
      }),
    )
    .default([]),
  // Copies of the channels' pictures, files of the export itself.
  pictures: z.array(z.string().regex(/^channel-[0-9a-f-]{36}\.webp$/)).default([]),
});

const POLL_MS = 5000;
// A link that stands alone in a list keeps a 24 px target.
const LIST_LINK = "inline-flex min-h-6 min-w-6 pointer-coarse:min-h-11 items-center link-alone";
const MEGABYTE = 1024 * 1024;

// The manifest is a file, not an enveloped answer. A fixed function keeps the load from starting over on every render.
const readFile = <T,>(schema: ZodType<T>, path: string) => request(schema, path, { envelope: false });

// The files the export's own route serves, in the order they are listed.
const namesOf = (listed: z.infer<typeof manifest>) => [
  "manifest.json",
  ...listed.files.map(({ table }) => `${table}.jsonl`),
  ...listed.pictures,
];

function Files({ workspace, id }: { workspace: string; id: string }) {
  const base = `/api/v1/workspaces/${workspace}/data-exports/${id}/files`;
  const load = useLoad(manifest, `${base}/manifest.json`, 0, readFile);
  return (
    <Listed state={load.state} reload={load.reload} shape="rows">
      {(files) => (
        <ul className="flex flex-col gap-1">
          {namesOf(files).map((name) => (
            <li key={name}>
              <a className={LIST_LINK} href={`${base}/${name}`} download>
                {name}
              </a>
            </li>
          ))}
          {files.media.map((medium) => (
            <li key={medium.asset_id}>
              <a className={LIST_LINK} href={medium.path} download>
                {`media-${medium.asset_id}`}
              </a>
            </li>
          ))}
        </ul>
      )}
    </Listed>
  );
}

function Outcome({ workspace, row }: { workspace: string; row: Row }) {
  if (row.state === "ready")
    return (
      <>
        <p>
          <Trans id="data_export.ready">
            Ready, <LocalizedNumber value={Math.max(1, Math.round((row.byte_size ?? 0) / MEGABYTE))} /> MB.
            The files can be downloaded until <LocalizedDateTime value={new Date(row.expires_at)} />.
          </Trans>
        </p>
        <Files workspace={workspace} id={row.id} />
      </>
    );
  if (row.state === "expired")
    return (
      <p>
        <Trans id="data_export.expired">
          This export expired and its files were removed. Request a new one.
        </Trans>
      </p>
    );
  if (row.state === "failed")
    return row.reason === "too_large" ? (
      <p>
        <Trans id="data_export.too_large">This export was too large to build. Nothing was kept.</Trans>
      </p>
    ) : (
      <p>
        <Trans id="data_export.failed">This export could not be built. Request it again.</Trans>
      </p>
    );
  return (
    <p>
      <Trans id="data_export.generating">Being prepared. This page updates by itself.</Trans>
    </p>
  );
}

function RequestButton({ workspace, onRequested }: { workspace: string; onRequested: () => void }) {
  const stepUp = useStepUp();
  const [post] = useState(keyedPost);
  const asking = useChange(async () => {
    await stepUp(() => post(made, `/api/v1/workspaces/${workspace}/data-exports`, undefined));
    onRequested();
  });
  return (
    <div className="flex flex-col items-start gap-3">
      <Button
        rank="primary"
        data-testid="export-request"
        busy={asking.pending}
        aria-disabled={asking.pending || !asking.online}
        onPress={() => void asking.run()}
      >
        <Trans id="data_export.request">Request an export</Trans>
      </Button>
      {asking.failure ? (
        <ErrorPanel focusOnMount error={asking.failure} {...changeCopy(asking.failure)} />
      ) : null}
    </div>
  );
}

function ExportList({ workspace, rows, poll }: { workspace: string; rows: Row[]; poll: () => void }) {
  const waiting = rows.some((row) => row.state === "queued" || row.state === "generating");
  useEffect(() => {
    if (!waiting) return;
    const timer = setInterval(poll, POLL_MS);
    return () => clearInterval(timer);
  }, [waiting, poll]);
  if (rows.length === 0)
    return (
      <EmptyState kind="cleared" title={<Trans id="data_export.none">No exports yet</Trans>}>
        <Trans id="data_export.none_hint">
          An export holds every table of this workspace as JSON Lines files.
        </Trans>
      </EmptyState>
    );
  return (
    <ul className="flex flex-col gap-5">
      {rows.map((row) => (
        <li key={row.id} data-testid={`export-${row.state}`} className="flex flex-col gap-2">
          <h2 className="text-md font-medium">
            <Trans id="data_export.asked_at">
              Asked <LocalizedDateTime value={new Date(row.created_at)} />
            </Trans>
          </h2>
          <Outcome workspace={workspace} row={row} />
        </li>
      ))}
    </ul>
  );
}

export function DataExportPage() {
  const { ws = "" } = useParams();
  const allowed = useCan(ws, "data.export");
  const load = useLoad(exportsSchema, `/api/v1/workspaces/${ws}/data-exports`);
  return (
    <>
      <h1 className="font-heading text-2xl">
        <Trans id="data_export.title">Data export</Trans>
      </h1>
      {allowed ? (
        <section className="flex max-w-prose flex-col gap-5">
          <p>
            <Trans id="data_export.intro">
              An export is a copy of this workspace's data. It stays for 7 days and then it is removed.
            </Trans>
          </p>
          <RequestButton workspace={ws} onRequested={load.reload} />
          <Listed state={load.state} reload={load.reload} shape="table">
            {(rows) => <ExportList workspace={ws} rows={rows} poll={load.poll} />}
          </Listed>
        </section>
      ) : (
        <p data-testid="export-not-allowed" className="text-text-muted">
          <Trans id="data_export.not_allowed">Only an Owner or Admin can export this workspace.</Trans>
        </p>
      )}
    </>
  );
}
