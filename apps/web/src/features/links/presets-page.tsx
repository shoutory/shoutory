import { Trans, useLingui } from "@lingui/react/macro";
import { type FormEvent, type ReactNode, useState } from "react";
import { useParams } from "react-router";
import { z } from "zod";
import { useLoad } from "../../account/use-load";
import { ApiError, request } from "../../http/client";
import { ForbiddenPage, NotFoundPage } from "../../pages/system-pages";
import { useOnline } from "../../shell/offline-banner";
import { isUnknownWorkspace, useCanEditPosts, useShellData } from "../../shell/shell-data";
import { Button } from "../../ui/button";
import { Card, CardActions, CardTitle } from "../../ui/card";
import { useSubmissionKey } from "../../ui/change-actions";
import { Dialog } from "../../ui/dialog";
import { DirText } from "../../ui/dir-text";
import { EmptyState } from "../../ui/empty-state";
import { ErrorPanel } from "../../ui/error-panel";
import { keepPlace } from "../../ui/keep-place";
import { LoadingStatus } from "../../ui/loading-status";
import { TextField } from "../../ui/text-field";
import { ImpactDialog } from "../labels/impact-dialog";
import { type Preset, presetList, presetSchema, presetsPath } from "./links-data";

// The UTM presets of a workspace (M-05): a named set of parameters a member adds to the links of one channel's text in
// the composer. A viewer reads; a member with posts.edit also adds, changes and deletes them. A link that already
// carries a utm_ parameter keeps it.
interface Fields {
  name: string;
  source: string;
  medium: string;
  campaign: string;
  content: string;
  term: string;
}
const EMPTY: Fields = { name: "", source: "", medium: "", campaign: "", content: "", term: "" };
const fieldsOf = (preset: Preset): Fields => ({
  ...preset,
  content: preset.content ?? "",
  term: preset.term ?? "",
});
const orNull = (text: string) => (text.trim() === "" ? null : text.trim());
const bodyOf = (form: Fields) => ({
  name: form.name.trim(),
  source: form.source.trim(),
  medium: form.medium.trim(),
  campaign: form.campaign.trim(),
  content: orNull(form.content),
  term: orNull(form.term),
});
// The server's order: name without case, then id.
const sorted = (presets: Preset[]) =>
  [...presets].sort(
    (a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()) || a.id.localeCompare(b.id),
  );
const incomplete = (form: Fields) =>
  [form.name, form.source, form.medium, form.campaign].some((text) => text.trim() === "");

function FormFields({ form, onChange }: { form: Fields; onChange: (form: Fields) => void }) {
  const { t } = useLingui();
  const set = (key: keyof Fields) => (value: string) => onChange({ ...form, [key]: value });
  return (
    <>
      <TextField
        label={t({ id: "links.presets.name", message: "Name" })}
        testId="preset-name"
        value={form.name}
        onChange={set("name")}
        maxLength={60}
      />
      <TextField
        label={t({ id: "links.presets.source", message: "Source" })}
        testId="preset-source"
        placeholder={t({ id: "links.ph.source", message: "newsletter" })}
        value={form.source}
        onChange={set("source")}
        ltr
      />
      <TextField
        label={t({ id: "links.presets.medium", message: "Medium" })}
        testId="preset-medium"
        placeholder={t({ id: "links.ph.medium", message: "email" })}
        value={form.medium}
        onChange={set("medium")}
        ltr
      />
      <TextField
        label={t({ id: "links.presets.campaign", message: "Campaign" })}
        testId="preset-campaign"
        placeholder={t({ id: "links.ph.campaign", message: "spring_sale" })}
        value={form.campaign}
        onChange={set("campaign")}
        ltr
      />
      <TextField
        label={t({ id: "links.presets.content", message: "Content (optional)" })}
        testId="preset-content"
        placeholder={t({ id: "links.ph.content", message: "header_banner" })}
        value={form.content}
        onChange={set("content")}
        ltr
      />
      <TextField
        label={t({ id: "links.presets.term", message: "Term (optional)" })}
        testId="preset-term"
        placeholder={t({ id: "links.ph.term", message: "running shoes" })}
        value={form.term}
        onChange={set("term")}
        ltr
      />
    </>
  );
}

function SaveFailed({ error }: { error: ApiError }) {
  return (
    <ErrorPanel
      focusOnMount
      error={error}
      what={<Trans id="links.presets.save_failed.what">We could not save this preset</Trans>}
      meaning={saveFailedMeaning(error)}
    />
  );
}

function saveFailedMeaning(error: ApiError): ReactNode {
  if (error.details?.reason === "preset_cap") {
    return (
      <Trans id="links.presets.save_failed.cap">
        This workspace has reached the limit of 100 presets. Delete one to add another.
      </Trans>
    );
  }
  return undefined;
}

function SaveButton({ busy, blocked }: { busy: boolean; blocked: boolean }) {
  const { t } = useLingui();
  const online = useOnline();
  return (
    <Button
      type="submit"
      data-testid="preset-save"
      busy={busy}
      aria-disabled={busy || !online || blocked}
      {...(online
        ? {}
        : { reason: t({ id: "auth.offline", message: "You are offline. This needs the server." }) })}
    >
      <Trans id="links.presets.save">Save</Trans>
    </Button>
  );
}

function useSave(workspace: string, preset: Preset | null, onSaved: (saved: Preset) => void) {
  const online = useOnline();
  const [form, setForm] = useState(preset === null ? EMPTY : fieldsOf(preset));
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<ApiError | null>(null);
  // A create pressed again after a lost answer carries the same key, so it leaves one preset.
  const submission = useSubmissionKey();
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || !online || incomplete(form)) return;
    setBusy(true);
    setFailure(null);
    const base = presetsPath(workspace);
    try {
      const saved = await request(presetSchema, preset === null ? base : `${base}/${preset.id}`, {
        method: preset === null ? "POST" : "PATCH",
        body: bodyOf(form),
        ...(preset === null ? { idempotencyKey: submission.keyFor(bodyOf(form)) } : {}),
      });
      submission.done();
      onSaved(saved);
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      setFailure(error);
      setBusy(false);
    }
  };
  return { form, setForm, busy, failure, submit };
}

function PresetForm({
  workspace,
  preset,
  onSaved,
  onClose,
}: {
  workspace: string;
  preset: Preset | null;
  onSaved: (saved: Preset) => void;
  onClose: () => void;
}) {
  const save = useSave(workspace, preset, onSaved);
  return (
    <Dialog
      isOpen
      locked={save.busy}
      onOpenChange={(open) => !open && onClose()}
      title={
        preset === null ? (
          <Trans id="links.presets.editor.new">New UTM preset</Trans>
        ) : (
          <Trans id="links.presets.editor.edit">Edit UTM preset</Trans>
        )
      }
    >
      <form
        onSubmit={(event) => void save.submit(event)}
        className="flex flex-col gap-3"
        data-testid="preset-form"
      >
        <FormFields form={save.form} onChange={save.setForm} />
        {save.failure === null ? null : <SaveFailed error={save.failure} />}
        <div className="flex flex-wrap justify-end gap-3">
          <Button onPress={onClose} aria-disabled={save.busy}>
            <Trans id="links.presets.cancel">Cancel</Trans>
          </Button>
          <SaveButton busy={save.busy} blocked={incomplete(save.form)} />
        </div>
      </form>
    </Dialog>
  );
}

function PresetRow({
  preset,
  canEdit,
  onEdit,
  onDelete,
}: {
  preset: Preset;
  canEdit: boolean;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const { source, medium, campaign } = preset;
  const { t } = useLingui();
  return (
    <Card as="li" row ref={keepPlace} data-testid="preset-row" className="items-center justify-between">
      <div className="flex flex-col gap-1">
        <CardTitle as="h3">
          <DirText>{preset.name}</DirText>
        </CardTitle>
        <span dir="ltr" className="text-sm text-text-muted">
          {`utm_source=${source} utm_medium=${medium} utm_campaign=${campaign}`}
        </span>
      </div>
      {canEdit ? (
        <CardActions
          name={preset.name}
          actions={[
            {
              id: "edit",
              testId: "preset-edit",
              label: t({ id: "links.presets.row.edit", message: "Edit" }),
              onAction: onEdit,
            },
            {
              id: "delete",
              testId: "preset-delete",
              label: t({ id: "links.presets.row.delete", message: "Delete" }),
              onAction: onDelete,
              danger: true,
            },
          ]}
        />
      ) : null}
    </Card>
  );
}

function PresetList({
  presets,
  canEdit,
  onNew,
  onEdit,
  onDelete,
}: {
  presets: Preset[];
  canEdit: boolean;
  onNew: () => void;
  onEdit: (preset: Preset) => void;
  onDelete: (preset: Preset) => void;
}) {
  const { t } = useLingui();
  if (presets.length === 0) {
    return (
      <EmptyState
        kind="first-use"
        title={<Trans id="links.presets.empty.title">No UTM presets yet</Trans>}
        {...(canEdit
          ? {
              action: {
                label: t({ id: "links.presets.empty.action", message: "Create a preset" }),
                onPress: onNew,
                testId: "preset-new-empty",
              },
            }
          : {})}
      >
        <Trans id="links.presets.empty.body">
          A preset adds the same tracking parameters to the links of a post, so you can tell where visits came
          from.
        </Trans>
      </EmptyState>
    );
  }
  return (
    <ul className="flex flex-col gap-3">
      {presets.map((preset) => (
        <PresetRow
          key={preset.id}
          preset={preset}
          canEdit={canEdit}
          onEdit={() => onEdit(preset)}
          onDelete={() => onDelete(preset)}
        />
      ))}
    </ul>
  );
}

function DeletePreset({
  workspace,
  preset,
  onClose,
  onDeleted,
}: {
  workspace: string;
  preset: Preset;
  onClose: () => void;
  onDeleted: () => void;
}) {
  return (
    <ImpactDialog
      danger
      title={
        <Trans id="links.presets.delete.title">
          Delete <DirText>{preset.name}</DirText>?
        </Trans>
      }
      impact={
        <Trans id="links.presets.delete.impact">
          Posts keep the links they already have. Only the preset is removed.
        </Trans>
      }
      confirm={<Trans id="links.presets.delete.confirm">Delete preset</Trans>}
      testId="preset-delete-confirm"
      onClose={onClose}
      run={async () => {
        await request(z.undefined(), `${presetsPath(workspace)}/${preset.id}`, {
          method: "DELETE",
          envelope: false,
        });
        onDeleted();
      }}
    />
  );
}

function Presets({
  workspace,
  presets,
  canEdit,
  onChange,
}: {
  workspace: string;
  presets: Preset[];
  canEdit: boolean;
  onChange: (presets: Preset[]) => void;
}) {
  const [editing, setEditing] = useState<{ preset: Preset | null } | null>(null);
  const [deleting, setDeleting] = useState<Preset | null>(null);
  return (
    <section className="flex flex-col gap-6" data-testid="presets-page">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="font-heading text-2xl">
          <Trans id="links.presets.title">UTM presets</Trans>
        </h1>
        {canEdit && presets.length > 0 ? (
          <Button rank="primary" data-testid="preset-new" onPress={() => setEditing({ preset: null })}>
            <Trans id="links.presets.new">New preset</Trans>
          </Button>
        ) : null}
      </div>
      <PresetList
        presets={presets}
        canEdit={canEdit}
        onNew={() => setEditing({ preset: null })}
        onEdit={(preset) => setEditing({ preset })}
        onDelete={setDeleting}
      />
      {editing === null ? null : (
        <PresetForm
          workspace={workspace}
          preset={editing.preset}
          onClose={() => setEditing(null)}
          onSaved={(saved) => {
            onChange(
              sorted(
                presets.some((one) => one.id === saved.id)
                  ? presets.map((one) => (one.id === saved.id ? saved : one))
                  : [...presets, saved],
              ),
            );
            setEditing(null);
          }}
        />
      )}
      {deleting === null ? null : (
        <DeletePreset
          workspace={workspace}
          preset={deleting}
          onClose={() => setDeleting(null)}
          onDeleted={() => {
            onChange(presets.filter((one) => one.id !== deleting.id));
            setDeleting(null);
          }}
        />
      )}
    </section>
  );
}

export function PresetsPage() {
  const { ws = "" } = useParams();
  const shell = useShellData();
  const canEdit = useCanEditPosts(ws);
  const loaded = useLoad(presetList, presetsPath(ws));
  if (isUnknownWorkspace(shell, ws)) return <NotFoundPage />;
  if (loaded.state.status === "failed") {
    if (loaded.state.error.state === "forbidden") return <ForbiddenPage />;
    return (
      <ErrorPanel
        focusOnMount
        error={loaded.state.error}
        what={<Trans id="links.presets.load.what">We could not load the UTM presets</Trans>}
        onRetry={loaded.reload}
      />
    );
  }
  if (loaded.state.status === "loading") {
    return (
      <LoadingStatus
        shape="rows"
        label={<Trans id="links.presets.loading">Loading UTM presets</Trans>}
        retry={loaded.reload}
        reserve="min-h-24"
      />
    );
  }
  return (
    <Presets
      workspace={ws}
      presets={loaded.state.data.items}
      canEdit={canEdit}
      onChange={(items) => loaded.replace({ items })}
    />
  );
}
