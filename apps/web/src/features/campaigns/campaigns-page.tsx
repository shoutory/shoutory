import { plural } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { LABEL_LIMITS } from "@shoutory/core/content/labels";
import { useState } from "react";
import { useParams } from "react-router";
import { z } from "zod";
import { useLoad } from "../../account/use-load";
import { keyedPost } from "../../http/client";
import { formatNumber } from "../../i18n/i18n";
import { ForbiddenPage, NotFoundPage } from "../../pages/system-pages";
import { isUnknownWorkspace, useCanEditPosts, useShellData } from "../../shell/shell-data";
import { Button } from "../../ui/button";
import { Card, CardActions } from "../../ui/card";
import { DirText } from "../../ui/dir-text";
import { EmptyState } from "../../ui/empty-state";
import { ErrorPanel } from "../../ui/error-panel";
import { keepPlace } from "../../ui/keep-place";
import { ListSearch } from "../../ui/list-search";
import { LoadingStatus } from "../../ui/loading-status";
import { useFormatPrefs } from "../../ui/localized";
import { PageHead } from "../../ui/page-head";
import { Switch } from "../../ui/switch";
import { StatusTag } from "../../ui/tag";
import { ImpactDialog } from "../labels/impact-dialog";
import { LabelChip } from "../labels/label-chip";
import { type Campaign, campaignSchema } from "../labels/label-data";
import { NamedColourEditor } from "../labels/named-colour-editor";

// The campaigns of a workspace. A campaign is archived, never deleted: its posts keep it, scheduled posts still publish,
// and the list hides it unless asked. Archiving says how many posts it holds first.
const campaignList = z.array(campaignSchema);
type Editing = { id: string | null } | null;

function CampaignRow({
  campaign,
  canEdit,
  onEdit,
  onArchive,
}: {
  campaign: Campaign;
  canEdit: boolean;
  onEdit: () => void;
  onArchive: () => void;
}) {
  const { t } = useLingui();
  const posts = campaign.post_count;
  const shown = formatNumber(posts, useFormatPrefs());
  const archived = campaign.archived_at !== null;
  return (
    <Card
      as="li"
      row
      ref={keepPlace}
      data-testid="campaign-row"
      data-archived={archived}
      className="items-center justify-between"
    >
      <div className="flex flex-wrap items-center gap-3">
        <LabelChip name={campaign.name} colour={campaign.colour} />
        <span className="text-sm text-text-muted">
          {t({
            id: "campaigns.row.posts",
            message: plural(posts, { 0: "No posts", one: "1 post", other: `${shown} posts` }),
          })}
        </span>
        {archived ? (
          <StatusTag data-testid="campaign-archived" tone="neutral" mark="archived">
            <Trans id="campaigns.row.archived">Archived</Trans>
          </StatusTag>
        ) : null}
      </div>
      {canEdit && !archived ? (
        <CardActions
          ref={keepPlace}
          name={campaign.name}
          actions={[
            {
              id: "edit",
              testId: "campaign-edit",
              label: t({ id: "campaigns.row.edit", message: "Edit" }),
              onAction: onEdit,
            },
            {
              id: "archive",
              testId: "campaign-archive",
              label: t({ id: "campaigns.row.archive", message: "Archive" }),
              onAction: onArchive,
            },
          ]}
        />
      ) : null}
    </Card>
  );
}

function ArchiveDialog({
  workspace,
  campaign,
  onClose,
  onArchived,
}: {
  workspace: string;
  campaign: Campaign;
  onClose: () => void;
  onArchived: (saved: Campaign) => void;
}) {
  const { t } = useLingui();
  const [post] = useState(keyedPost);
  const posts = campaign.post_count;
  const shown = formatNumber(posts, useFormatPrefs());
  const { name } = campaign;
  return (
    <ImpactDialog
      title={
        <Trans id="campaigns.archive.title">
          Archive <DirText>{name}</DirText>?
        </Trans>
      }
      impact={t({
        id: "campaigns.archive.impact",
        message: plural(posts, {
          0: "No post is in this campaign. It will no longer be offered for posts.",
          one: "1 post is in this campaign. It stays in it and keeps its schedule, so scheduled posts still publish. The campaign will no longer be offered for other posts.",
          other: `${shown} posts are in this campaign. They stay in it and keep their schedule, so scheduled posts still publish. The campaign will no longer be offered for other posts.`,
        }),
      })}
      confirm={<Trans id="campaigns.archive.confirm">Archive campaign</Trans>}
      testId="campaign-archive-confirm"
      onClose={onClose}
      run={async () => {
        const path = `/api/v1/workspaces/${workspace}/campaigns/${campaign.id}/archive`;
        onArchived(await post(campaignSchema, path, {}));
      }}
    />
  );
}

function CampaignList({
  campaigns,
  canEdit,
  searched,
  onClearSearch,
  onNew,
  onEdit,
  onArchive,
}: {
  campaigns: Campaign[];
  canEdit: boolean;
  /** The words the list was searched for; the list is empty because nothing matched them. */
  searched: boolean;
  onClearSearch: () => void;
  onNew: () => void;
  onEdit: (campaign: Campaign) => void;
  onArchive: (campaign: Campaign) => void;
}) {
  const { t } = useLingui();
  if (campaigns.length === 0 && searched) {
    return (
      <EmptyState
        kind="filtered-out"
        title={<Trans id="campaigns.search.empty">No campaigns match your search</Trans>}
        onClearFilters={onClearSearch}
      >
        <span data-testid="campaigns-search-empty">
          <Trans id="campaigns.search.empty_meaning">Try other words, or fewer of them.</Trans>
        </span>
      </EmptyState>
    );
  }
  if (campaigns.length === 0) {
    return (
      <EmptyState
        kind="first-use"
        title={<Trans id="campaigns.empty.title">No campaigns yet</Trans>}
        {...(canEdit
          ? {
              action: {
                label: t({ id: "campaigns.empty.action", message: "Create a campaign" }),
                onPress: onNew,
                testId: "campaign-new-empty",
              },
            }
          : {})}
      >
        <Trans id="campaigns.empty.body">
          A campaign groups the posts of one push, such as a launch. A post belongs to one campaign.
        </Trans>
      </EmptyState>
    );
  }
  return (
    <ul className="flex flex-col gap-3">
      {campaigns.map((campaign) => (
        <CampaignRow
          key={campaign.id}
          campaign={campaign}
          canEdit={canEdit}
          onEdit={() => onEdit(campaign)}
          onArchive={() => onArchive(campaign)}
        />
      ))}
    </ul>
  );
}

type CampaignSearch = { q: string; pending: boolean; onSearch: (q: string) => void };

// The list, with the search above it once there is something to search or a search is on.
function SearchedList({
  campaigns,
  canEdit,
  search,
  onNew,
  onEdit,
  onArchive,
}: {
  campaigns: Campaign[];
  canEdit: boolean;
  search: CampaignSearch;
  onNew: () => void;
  onEdit: (campaign: Campaign) => void;
  onArchive: (campaign: Campaign) => void;
}) {
  const { t } = useLingui();
  const list = (
    <CampaignList
      campaigns={campaigns}
      canEdit={canEdit}
      searched={search.q !== ""}
      onClearSearch={() => search.onSearch("")}
      onNew={onNew}
      onEdit={onEdit}
      onArchive={onArchive}
    />
  );
  if (campaigns.length === 0 && search.q === "") return list;
  return (
    <ListSearch
      label={t({ id: "campaigns.search.label", message: "Search campaigns" })}
      testId="campaigns-search"
      {...search}
    >
      {list}
    </ListSearch>
  );
}

const withSaved = (campaigns: Campaign[], saved: Campaign) =>
  campaigns.some((one) => one.id === saved.id)
    ? campaigns.map((one) => (one.id === saved.id ? saved : one))
    : [...campaigns, saved];

const NewCampaign = ({ onPress }: { onPress: () => void }) => (
  <Button rank="primary" data-testid="campaign-new" onPress={onPress}>
    <Trans id="campaigns.new">New campaign</Trans>
  </Button>
);

function Campaigns({
  workspace,
  campaigns,
  canEdit,
  showArchived,
  search,
  onShowArchived,
  onChange,
  onStale,
}: {
  workspace: string;
  campaigns: Campaign[];
  canEdit: boolean;
  search: CampaignSearch;
  showArchived: boolean;
  onShowArchived: (on: boolean) => void;
  onChange: (campaigns: Campaign[]) => void;
  /** The campaign being edited was changed by someone else: read the list again. */
  onStale: () => void;
}) {
  const [editing, setEditing] = useState<Editing>(null);
  const [archiving, setArchiving] = useState<Campaign | null>(null);
  // The editor follows the list: after a reload it holds the campaign as it now is, and closes when it is gone.
  const item = campaigns.find((one) => one.id === editing?.id) ?? null;
  const replaced = (saved: Campaign) => withSaved(campaigns, saved);
  return (
    <section className="flex flex-col gap-6" data-testid="campaigns-page">
      <PageHead
        title={<Trans id="campaigns.title">Campaigns</Trans>}
        action={canEdit ? <NewCampaign onPress={() => setEditing({ id: null })} /> : null}
      />
      <Switch
        label={<Trans id="campaigns.show_archived">Show archived campaigns</Trans>}
        isSelected={showArchived}
        onChange={onShowArchived}
      />
      <SearchedList
        campaigns={campaigns}
        canEdit={canEdit}
        search={search}
        onNew={() => setEditing({ id: null })}
        onEdit={(campaign) => setEditing({ id: campaign.id })}
        onArchive={setArchiving}
      />
      {editing === null || (editing.id !== null && item === null) ? null : (
        <NamedColourEditor
          workspace={workspace}
          kind="campaigns"
          item={item}
          onStale={onStale}
          schema={campaignSchema}
          maxLength={LABEL_LIMITS.campaignName}
          title={
            editing.id === null ? (
              <Trans id="campaigns.editor.new">New campaign</Trans>
            ) : (
              <Trans id="campaigns.editor.edit">Edit campaign</Trans>
            )
          }
          onClose={() => setEditing(null)}
          onSaved={(saved) => {
            onChange(replaced(saved));
            setEditing(null);
          }}
        />
      )}
      {archiving === null ? null : (
        <ArchiveDialog
          workspace={workspace}
          campaign={archiving}
          onClose={() => setArchiving(null)}
          onArchived={(saved) => {
            onChange(showArchived ? replaced(saved) : campaigns.filter((one) => one.id !== saved.id));
            setArchiving(null);
          }}
        />
      )}
    </section>
  );
}

export function CampaignsPage() {
  const { ws = "" } = useParams();
  const shell = useShellData();
  const canEdit = useCanEditPosts(ws);
  const [showArchived, setShowArchived] = useState(false);
  // The campaign list is bounded by its cap, so one read holds all of it.
  const [q, setQ] = useState("");
  const query = new URLSearchParams({
    ...(showArchived ? { archived: "true" } : {}),
    ...(q === "" ? {} : { q }),
  });
  const campaigns = useLoad(
    campaignList,
    `/api/v1/workspaces/${ws}/campaigns${query.size > 0 ? `?${query}` : ""}`,
  );
  if (isUnknownWorkspace(shell, ws)) return <NotFoundPage />;
  if (campaigns.state.status === "failed") {
    if (campaigns.state.error.state === "forbidden") return <ForbiddenPage />;
    return (
      <ErrorPanel
        focusOnMount
        error={campaigns.state.error}
        what={<Trans id="campaigns.load.what">We could not load the campaigns</Trans>}
        onRetry={campaigns.reload}
      />
    );
  }
  if (campaigns.state.status === "loading") {
    return (
      <LoadingStatus
        shape="rows"
        label={<Trans id="campaigns.loading">Loading campaigns</Trans>}
        retry={campaigns.reload}
        reserve="min-h-24"
      />
    );
  }
  return (
    <Campaigns
      workspace={ws}
      campaigns={campaigns.state.data}
      canEdit={canEdit}
      showArchived={showArchived}
      search={{ q, pending: campaigns.pending, onSearch: setQ }}
      onShowArchived={setShowArchived}
      onChange={campaigns.replace}
      onStale={campaigns.refresh}
    />
  );
}
