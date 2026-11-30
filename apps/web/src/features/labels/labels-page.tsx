import { plural } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { LABEL_LIMITS } from "@shoutory/core/content/labels";
import { useState } from "react";
import { useParams } from "react-router";
import { z } from "zod";
import { useLoad } from "../../account/use-load";
import { request } from "../../http/client";
import { formatNumber } from "../../i18n/i18n";
import { ForbiddenPage, NotFoundPage } from "../../pages/system-pages";
import { isUnknownWorkspace, useCanEditPosts, useShellData } from "../../shell/shell-data";
import { Button } from "../../ui/button";
import { DirText } from "../../ui/dir-text";
import { EmptyState } from "../../ui/empty-state";
import { ErrorPanel } from "../../ui/error-panel";
import { LoadingStatus } from "../../ui/loading-status";
import { useFormatPrefs } from "../../ui/localized";
import { ImpactDialog } from "./impact-dialog";
import { LabelChip } from "./label-chip";
import { deletedSchema, type Label, labelSchema } from "./label-data";
import { NamedColourEditor } from "./named-colour-editor";

// The labels of a workspace: a coloured name a post carries. A viewer reads; a member with posts.edit also creates,
// changes and deletes them. Deleting says how many posts carry the label first.
const labelList = z.array(labelSchema);
type Editing = { id: string | null } | null;

function LabelRow({
  label,
  canEdit,
  onEdit,
  onDelete,
}: {
  label: Label;
  canEdit: boolean;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const { t } = useLingui();
  const posts = label.post_count;
  const shown = formatNumber(posts, useFormatPrefs());
  return (
    <li
      data-testid="label-row"
      className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-border p-4"
    >
      <div className="flex flex-wrap items-center gap-3">
        <LabelChip name={label.name} colour={label.colour} />
        <span className="text-sm text-text-muted">
          {t({
            id: "labels.row.posts",
            message: plural(posts, {
              0: "No posts",
              one: "1 post",
              other: `${shown} posts`,
            }),
          })}
        </span>
      </div>
      {canEdit ? (
        <div className="flex flex-wrap gap-3">
          <Button data-testid="label-edit" onPress={onEdit}>
            <Trans id="labels.row.edit">Edit</Trans>
          </Button>
          <Button data-testid="label-delete" onPress={onDelete}>
            <Trans id="labels.row.delete">Delete</Trans>
          </Button>
        </div>
      ) : null}
    </li>
  );
}

function DeleteDialog({
  workspace,
  label,
  onClose,
  onDeleted,
}: {
  workspace: string;
  label: Label;
  onClose: () => void;
  onDeleted: () => void;
}) {
  const { t } = useLingui();
  const posts = label.post_count;
  const shown = formatNumber(posts, useFormatPrefs());
  const { name } = label;
  return (
    <ImpactDialog
      title={
        <Trans id="labels.delete.title">
          Delete <DirText>{name}</DirText>?
        </Trans>
      }
      impact={t({
        id: "labels.delete.impact",
        message: plural(posts, {
          0: "No post uses this label.",
          one: "Used by 1 post. It is taken off that post, and the post stays.",
          other: `Used by ${shown} posts. It is taken off them, and the posts stay.`,
        }),
      })}
      confirm={<Trans id="labels.delete.confirm">Delete label</Trans>}
      testId="label-delete-confirm"
      onClose={onClose}
      run={async () => {
        await request(deletedSchema, `/api/v1/workspaces/${workspace}/labels/${label.id}`, {
          method: "DELETE",
        });
        onDeleted();
      }}
    />
  );
}

function LabelList({
  labels,
  canEdit,
  onNew,
  onEdit,
  onDelete,
}: {
  labels: Label[];
  canEdit: boolean;
  onNew: () => void;
  onEdit: (label: Label) => void;
  onDelete: (label: Label) => void;
}) {
  const { t } = useLingui();
  if (labels.length === 0) {
    return (
      <EmptyState
        kind="first-use"
        title={<Trans id="labels.empty.title">No labels yet</Trans>}
        {...(canEdit
          ? {
              action: {
                label: t({ id: "labels.empty.action", message: "Create a label" }),
                onPress: onNew,
                testId: "label-new-empty",
              },
            }
          : {})}
      >
        <Trans id="labels.empty.body">
          A label is a coloured name you put on posts, so you can find them later.
        </Trans>
      </EmptyState>
    );
  }
  return (
    <ul className="flex flex-col gap-3">
      {labels.map((label) => (
        <LabelRow
          key={label.id}
          label={label}
          canEdit={canEdit}
          onEdit={() => onEdit(label)}
          onDelete={() => onDelete(label)}
        />
      ))}
    </ul>
  );
}

function Labels({
  workspace,
  labels,
  canEdit,
  onChange,
  onStale,
}: {
  workspace: string;
  labels: Label[];
  canEdit: boolean;
  onChange: (labels: Label[]) => void;
  /** The label being edited was changed by someone else: read the list again. */
  onStale: () => void;
}) {
  const [editing, setEditing] = useState<Editing>(null);
  const [deleting, setDeleting] = useState<Label | null>(null);
  const limit = LABEL_LIMITS.perWorkspace;
  // The editor follows the list: after a reload it holds the label as it now is, and closes when the label is gone.
  const item = labels.find((one) => one.id === editing?.id) ?? null;
  return (
    <section className="flex flex-col gap-6" data-testid="labels-page">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="font-heading text-2xl">
          <Trans id="labels.title">Labels</Trans>
        </h1>
        {canEdit && labels.length > 0 ? (
          <Button data-testid="label-new" onPress={() => setEditing({ id: null })}>
            <Trans id="labels.new">New label</Trans>
          </Button>
        ) : null}
      </div>
      {labels.length >= limit ? (
        <p role="status" data-testid="labels-full" className="text-text-muted">
          <Trans id="labels.full">This workspace has reached its limit of {limit} labels.</Trans>
        </p>
      ) : null}
      <LabelList
        labels={labels}
        canEdit={canEdit}
        onNew={() => setEditing({ id: null })}
        onEdit={(label) => setEditing({ id: label.id })}
        onDelete={setDeleting}
      />
      {editing === null || (editing.id !== null && item === null) ? null : (
        <NamedColourEditor
          workspace={workspace}
          kind="labels"
          item={item}
          schema={labelSchema}
          maxLength={LABEL_LIMITS.labelName}
          title={
            editing.id === null ? (
              <Trans id="labels.editor.new">New label</Trans>
            ) : (
              <Trans id="labels.editor.edit">Edit label</Trans>
            )
          }
          onStale={onStale}
          onClose={() => setEditing(null)}
          onSaved={(saved) => {
            onChange(
              labels.some((one) => one.id === saved.id)
                ? labels.map((one) => (one.id === saved.id ? saved : one))
                : [...labels, saved],
            );
            setEditing(null);
          }}
        />
      )}
      {deleting === null ? null : (
        <DeleteDialog
          workspace={workspace}
          label={deleting}
          onClose={() => setDeleting(null)}
          onDeleted={() => {
            onChange(labels.filter((one) => one.id !== deleting.id));
            setDeleting(null);
          }}
        />
      )}
    </section>
  );
}

export function LabelsPage() {
  const { ws = "" } = useParams();
  const shell = useShellData();
  const canEdit = useCanEditPosts(ws);
  // The label list is bounded by its cap, so one read holds all of it.
  const labels = useLoad(labelList, `/api/v1/workspaces/${ws}/labels`);
  if (isUnknownWorkspace(shell, ws)) return <NotFoundPage />;
  if (labels.state.status === "failed") {
    if (labels.state.error.state === "forbidden") return <ForbiddenPage />;
    return (
      <ErrorPanel
        focusOnMount
        error={labels.state.error}
        what={<Trans id="labels.load.what">We could not load the labels</Trans>}
        meaning={<Trans id="labels.load.meaning">Nothing was changed. Try again.</Trans>}
        onRetry={labels.reload}
      />
    );
  }
  if (labels.state.status === "loading") {
    return (
      <LoadingStatus
        label={<Trans id="labels.loading">Loading labels</Trans>}
        retry={labels.reload}
        className="min-h-24"
      />
    );
  }
  return (
    <Labels
      workspace={ws}
      labels={labels.state.data}
      canEdit={canEdit}
      onChange={labels.replace}
      onStale={labels.refresh}
    />
  );
}
