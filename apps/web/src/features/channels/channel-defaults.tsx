import { Trans, useLingui } from "@lingui/react/macro";
import { useState } from "react";
import { Link } from "react-router";
import { useLoad } from "../../account/use-load";
import { ApiError, request, requestPages } from "../../http/client";
import { useOnline } from "../../shell/offline-banner";
import { ErrorPanel } from "../../ui/error-panel";
import { LoadingStatus } from "../../ui/loading-status";
import { Select, type SelectOption } from "../../ui/select";
import { helperBase, snippetList } from "../composer/helpers/helpers-data";
import { presetList, presetsPath } from "../links/links-data";
import { type Channel, channelSchema } from "./channel-facts";
import { useSignIn } from "./channels-hub";

const NONE = "none";

interface Choice {
  readonly signature_id: string | null;
  readonly utm_preset_id: string | null;
}

function useSaveDefaults(base: string, onChange: (row: Channel) => void) {
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<ApiError | null>(null);
  const expired = useSignIn();
  const save = async (body: Choice) => {
    setBusy(true);
    setRefused(null);
    try {
      onChange(await request(channelSchema, `${base}/defaults`, { method: "PUT", body }));
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      if (error.state === "session_expired") expired();
      else setRefused(error);
    } finally {
      setBusy(false);
    }
  };
  return { busy, refused, save };
}

function Refused({ error }: { error: ApiError }) {
  return (
    <p data-testid="channel-defaults-error" role="alert" className="text-sm">
      {error.state === "forbidden" ? (
        <Trans id="channels.detail.forbidden">
          You cannot change this channel. Ask an owner or admin of this workspace.
        </Trans>
      ) : (
        <Trans id="channels.detail.failed">Nothing was changed. Try again, or reload the page.</Trans>
      )}
    </p>
  );
}

interface PickProps {
  label: string;
  testId: string;
  value: string | null;
  named: readonly SelectOption[];
  busy: boolean;
  onChange: (value: string | null) => void;
}

function Pick({ label, testId, value, named, busy, onChange }: PickProps) {
  const { t } = useLingui();
  const online = useOnline();
  const none = t({ id: "channels.defaults.none", message: "None" });
  const reason = online
    ? t({ id: "channels.defaults.saving", message: "Saving" })
    : t({ id: "auth.offline", message: "You are offline. This needs the server." });
  return (
    <Select
      label={label}
      testId={testId}
      value={value ?? NONE}
      options={[{ value: NONE, label: none }, ...named]}
      onChange={(next) => onChange(next === NONE ? null : next)}
      unavailable={busy || !online}
      reason={reason}
    />
  );
}

function useLists(ws: string) {
  const snippets = useLoad(snippetList, `${helperBase(ws)}/snippets?limit=100`, 0, requestPages);
  const presets = useLoad(presetList, presetsPath(ws));
  const reload = () => {
    snippets.reload();
    presets.reload();
  };
  if (snippets.state.status === "failed")
    return { status: "failed" as const, error: snippets.state.error, reload };
  if (presets.state.status === "failed")
    return { status: "failed" as const, error: presets.state.error, reload };
  if (snippets.state.status === "loading" || presets.state.status === "loading")
    return { status: "loading" as const, reload };
  const signatures = snippets.state.data.filter((one) => one.kind === "signature");
  return { status: "done" as const, signatures, presets: presets.state.data.items, reload };
}

interface ChoicesProps {
  ws: string;
  base: string;
  row: Channel;
  onChange: (row: Channel) => void;
  signatures: readonly { id: string; name: string }[];
  presets: readonly { id: string; name: string }[];
}

const optionsOf = (rows: readonly { id: string; name: string }[]) =>
  rows.map((one) => ({ value: one.id, label: one.name }));

function Choices({ ws, base, row, onChange, signatures, presets }: ChoicesProps) {
  const { t } = useLingui();
  const change = useSaveDefaults(base, onChange);
  const now = { signature_id: row.default_signature_id, utm_preset_id: row.default_utm_preset_id };
  return (
    <>
      {signatures.length === 0 ? (
        <p className="text-sm" data-testid="channel-signature-none-yet">
          <Trans id="channels.defaults.no_signature">
            No signatures yet.{" "}
            <Link to={`/w/${ws}/posts/new`} className="text-link underline">
              Write one under Saved text in a new post
            </Link>
            .
          </Trans>
        </p>
      ) : (
        <Pick
          label={t({ id: "channels.defaults.signature", message: "Signature" })}
          testId="channel-signature"
          value={now.signature_id}
          named={optionsOf(signatures)}
          busy={change.busy}
          onChange={(signature_id) => void change.save({ ...now, signature_id })}
        />
      )}
      {presets.length === 0 ? (
        <p className="text-sm" data-testid="channel-utm-none-yet">
          <Trans id="channels.defaults.no_utm">
            No UTM presets yet.{" "}
            <Link to={`/w/${ws}/utm-presets`} className="text-link underline">
              Make one
            </Link>
            .
          </Trans>
        </p>
      ) : (
        <Pick
          label={t({ id: "channels.defaults.utm", message: "UTM preset" })}
          testId="channel-utm"
          value={now.utm_preset_id}
          named={optionsOf(presets)}
          busy={change.busy}
          onChange={(utm_preset_id) => void change.save({ ...now, utm_preset_id })}
        />
      )}
      {change.refused === null ? null : <Refused error={change.refused} />}
    </>
  );
}

/** What a new post adds to this channel's text: a signature and the UTM values for its links. */
export function ChannelDefaults({ ws, base, row, onChange }: Omit<ChoicesProps, "signatures" | "presets">) {
  const lists = useLists(ws);
  return (
    <section data-testid="channel-defaults" className="flex w-full max-w-prose flex-col gap-3">
      <h2 className="font-heading text-lg">
        <Trans id="channels.defaults.title">Added to posts</Trans>
      </h2>
      <p className="text-sm text-text-muted">
        <Trans id="channels.defaults.about">
          A new post adds these to this channel's text. You can turn them off for each post.
        </Trans>
      </p>
      {lists.status === "failed" ? (
        <ErrorPanel
          error={lists.error}
          what={<Trans id="channels.defaults.load_failed">We could not load your choices</Trans>}
          meaning={<Trans id="channels.defaults.load_failed.meaning">Nothing was changed. Try again.</Trans>}
          onRetry={lists.reload}
        />
      ) : lists.status === "done" ? (
        <Choices
          ws={ws}
          base={base}
          row={row}
          onChange={onChange}
          signatures={lists.signatures}
          presets={lists.presets}
        />
      ) : (
        <LoadingStatus
          shape="form"
          label={<Trans id="channels.defaults.loading">Loading signatures and UTM presets</Trans>}
          retry={lists.reload}
        />
      )}
    </section>
  );
}
