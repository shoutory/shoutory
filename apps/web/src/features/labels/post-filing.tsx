import { Trans, useLingui } from "@lingui/react/macro";
import { LABEL_LIMITS } from "@shoutory/core/content/labels";
import { type ReactNode, useEffect, useState } from "react";
import { Checkbox } from "react-aria-components";
import { Link } from "react-router";
import { type ZodType, z } from "zod";
import { useLoad } from "../../account/use-load";
import { ApiError, request } from "../../http/client";
import { useOnline } from "../../shell/offline-banner";
import { Box } from "../../ui/box";
import { Button } from "../../ui/button";
import { isolate } from "../../ui/dir-text";
import { ErrorPanel } from "../../ui/error-panel";
import { LoadingStatus } from "../../ui/loading-status";
import { Select } from "../../ui/select";
import { ColourDot, LabelChip } from "./label-chip";
import { campaignSchema, type Filing, filingSchema, labelSchema } from "./label-data";

// The labels and the campaign of a saved post, beside its schedule and outside its draft: each change is saved at once,
// never makes a new version, and never changes who must approve. A viewer sees the names and changes nothing.
const NO_CAMPAIGN = "none";
const labelList = z.array(labelSchema);
const campaignList = z.array(campaignSchema);
const set = z.looseObject({});
const labelsAnswer = z.object({ labels: z.array(z.object({ id: z.string() })) });

function Failure({ error }: { error: ApiError }) {
  const reason = String(error.details?.reason ?? "");
  const perPost = LABEL_LIMITS.perPost;
  let meaning: ReactNode = <Trans id="labels.filing.failed.meaning">Nothing was changed. Try again.</Trans>;
  if (reason === "post_label_cap") {
    meaning = (
      <Trans id="labels.filing.failed.cap">A post holds at most {perPost} labels. Take one off first.</Trans>
    );
  } else if (reason === "campaign_archived") {
    meaning = <Trans id="labels.filing.failed.archived">That campaign is archived. Choose another.</Trans>;
  }
  return (
    <ErrorPanel
      focusOnMount
      error={error}
      what={<Trans id="labels.filing.failed.what">We could not save this</Trans>}
      meaning={meaning}
    />
  );
}

/** One save of the filing: busy while it runs, the refusal kept for the screen, the page told when it worked. */
function useFile(workspace: string, postId: string, onChanged: () => void) {
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<ApiError | null>(null);
  const put = async <T,>(
    part: "labels" | "campaign",
    body: unknown,
    answer: ZodType<T>,
  ): Promise<T | null> => {
    setBusy(true);
    setFailure(null);
    try {
      const done = await request(answer, `/api/v1/workspaces/${workspace}/posts/${postId}/${part}`, {
        method: "PUT",
        body,
      });
      onChanged();
      return done;
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      setFailure(error);
      return null;
    } finally {
      setBusy(false);
    }
  };
  return { busy, failure, put };
}

/**
 * The labels ticked now. The next set is built from the last answer of the server, not from the page's older copy of
 * the post, so two changes in a row keep both; the page's own copy replaces it whenever it reads the post again.
 */
function useChosen(filing: Filing): [string[], (ids: string[]) => void] {
  const own = filing.labels.map((label) => label.id).join(",");
  const [chosen, setChosen] = useState<string[]>(() => (own === "" ? [] : own.split(",")));
  useEffect(() => setChosen(own === "" ? [] : own.split(",")), [own]);
  return [chosen, setChosen];
}

function LabelPicker({
  workspace,
  chosen,
  busy,
  onChange,
}: {
  workspace: string;
  chosen: readonly string[];
  busy: boolean;
  onChange: (ids: string[]) => void;
}) {
  const perPost = LABEL_LIMITS.perPost;
  const online = useOnline();
  const unavailable = busy || !online;
  const labels = useLoad(labelList, `/api/v1/workspaces/${workspace}/labels`);
  if (labels.state.status === "failed") {
    return (
      <ErrorPanel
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
        shape="form"
        label={<Trans id="labels.loading">Loading labels</Trans>}
        retry={labels.reload}
        reserve="min-h-8"
      />
    );
  }
  if (labels.state.data.length === 0) {
    return (
      <p data-testid="filing-no-labels">
        <Trans id="labels.filing.none_yet">There are no labels yet.</Trans>{" "}
        <Link to={`/w/${workspace}/labels`} className="text-link underline">
          <Trans id="labels.filing.create">Create one</Trans>
        </Link>
      </p>
    );
  }
  return (
    <fieldset className="flex flex-col gap-2" data-testid="filing-label-picker" aria-busy={busy}>
      <legend className="sr-only">
        <Trans id="labels.filing.pick">Choose labels</Trans>
      </legend>
      {labels.state.data.map((label) => (
        <Checkbox
          key={label.id}
          isSelected={chosen.includes(label.id)}
          aria-disabled={unavailable}
          data-testid={`filing-label-${label.id}`}
          // A tick while a save runs or offline is ignored, so a second set is never built from an older one.
          onChange={(on) => {
            if (unavailable) return;
            onChange(on ? [...chosen, label.id] : chosen.filter((id) => id !== label.id));
          }}
          className="group flex min-h-6 pointer-coarse:min-h-11 items-center gap-3 outline-none"
        >
          <Box />
          <ColourDot colour={label.colour} />
          <bdi dir="auto">{label.name}</bdi>
        </Checkbox>
      ))}
      <p className="text-sm text-text-muted">
        <Trans id="labels.filing.limit">At most {perPost} labels on a post.</Trans>
      </p>
      {online ? null : (
        <p data-testid="filing-offline" role="status" className="text-sm text-text-muted">
          <Trans id="auth.offline">You are offline. This needs the server.</Trans>
        </p>
      )}
    </fieldset>
  );
}

function CampaignChoice({
  workspace,
  filing,
  busy,
  onChange,
}: {
  workspace: string;
  filing: Filing;
  busy: boolean;
  onChange: (id: string | null) => void;
}) {
  const { t } = useLingui();
  const online = useOnline();
  const campaigns = useLoad(campaignList, `/api/v1/workspaces/${workspace}/campaigns`);
  if (campaigns.state.status === "failed") {
    return (
      <ErrorPanel
        error={campaigns.state.error}
        what={<Trans id="campaigns.load.what">We could not load the campaigns</Trans>}
        meaning={<Trans id="campaigns.load.meaning">Nothing was changed. Try again.</Trans>}
        onRetry={campaigns.reload}
      />
    );
  }
  if (campaigns.state.status === "loading") {
    return (
      <LoadingStatus
        shape="form"
        label={<Trans id="campaigns.loading">Loading campaigns</Trans>}
        retry={campaigns.reload}
        reserve="min-h-16"
      />
    );
  }
  const own = filing.campaign;
  const offered = campaigns.state.data.filter((one) => one.id !== own?.id);
  const archivedNote = t({ id: "labels.filing.archived_mark", message: "(archived)" });
  const options = [
    { value: NO_CAMPAIGN, label: t({ id: "labels.filing.no_campaign", message: "No campaign" }) },
    ...(own
      ? [{ value: own.id, label: own.archived ? `${isolate(own.name)} ${archivedNote}` : isolate(own.name) }]
      : []),
    ...offered.map((one) => ({ value: one.id, label: isolate(one.name) })),
  ];
  return (
    <Select
      label={t({ id: "labels.filing.campaign", message: "Campaign" })}
      testId="filing-campaign"
      value={own?.id ?? NO_CAMPAIGN}
      options={options}
      unavailable={busy || !online}
      {...(online
        ? {}
        : { reason: t({ id: "auth.offline", message: "You are offline. This needs the server." }) })}
      onChange={(value) => onChange(value === NO_CAMPAIGN ? null : value)}
    />
  );
}

/** The filing of a saved post in the composer, which has no detail of its own: it reads the two fields it shows. */
export function SavedPostFiling({
  workspace,
  postId,
  canEdit,
}: {
  workspace: string;
  postId: string;
  canEdit: boolean;
}) {
  const filing = useLoad(filingSchema, `/api/v1/workspaces/${workspace}/posts/${postId}`);
  if (filing.state.status === "failed") {
    return (
      <ErrorPanel
        error={filing.state.error}
        what={<Trans id="labels.filing.load.what">We could not load the labels and campaign</Trans>}
        meaning={<Trans id="labels.filing.load.meaning">Nothing was changed. Try again.</Trans>}
        onRetry={filing.reload}
      />
    );
  }
  if (filing.state.status === "loading") {
    return (
      <LoadingStatus
        shape="form"
        label={<Trans id="labels.filing.loading">Loading labels and campaign</Trans>}
        retry={filing.reload}
        reserve="min-h-24"
      />
    );
  }
  return (
    <PostFiling
      workspace={workspace}
      postId={postId}
      filing={filing.state.data}
      canEdit={canEdit}
      onChanged={filing.refresh}
    />
  );
}

export function PostFiling({
  workspace,
  postId,
  filing,
  canEdit,
  onChanged,
}: {
  workspace: string;
  postId: string;
  filing: Filing;
  canEdit: boolean;
  onChanged: () => void;
}) {
  const [picking, setPicking] = useState(false);
  const { busy, failure, put } = useFile(workspace, postId, onChanged);
  const [chosen, setChosen] = useChosen(filing);
  const tick = async (ids: string[]) => {
    const done = await put("labels", { label_ids: ids }, labelsAnswer);
    if (done) setChosen(done.labels.map((label) => label.id));
  };
  return (
    <section data-testid="post-filing" className="flex flex-col gap-4" aria-labelledby="post-filing-title">
      <h2 id="post-filing-title" className="font-heading text-lg">
        <Trans id="labels.filing.title">Labels and campaign</Trans>
      </h2>
      <div className="flex flex-col gap-2">
        <h3 className="text-sm font-medium">
          <Trans id="labels.filing.labels">Labels</Trans>
        </h3>
        {filing.labels.length === 0 ? (
          <p data-testid="filing-empty" className="text-text-muted">
            <Trans id="labels.filing.no_labels">No labels</Trans>
          </p>
        ) : (
          <ul className="flex flex-wrap gap-2">
            {filing.labels.map((label) => (
              <li key={label.id}>
                <LabelChip name={label.name} colour={label.colour} />
              </li>
            ))}
          </ul>
        )}
        {canEdit ? (
          <div className="flex flex-col items-start gap-2">
            <Button data-testid="filing-edit-labels" onPress={() => setPicking((now) => !now)}>
              {picking ? (
                <Trans id="labels.filing.done">Done</Trans>
              ) : (
                <Trans id="labels.filing.edit">Edit labels</Trans>
              )}
            </Button>
            {picking ? (
              <LabelPicker
                workspace={workspace}
                chosen={chosen}
                busy={busy}
                onChange={(ids) => void tick(ids)}
              />
            ) : null}
          </div>
        ) : null}
      </div>
      <div className="flex flex-col gap-2">
        {canEdit ? (
          <CampaignChoice
            workspace={workspace}
            filing={filing}
            busy={busy}
            onChange={(id) => void put("campaign", { campaign_id: id }, set)}
          />
        ) : (
          <>
            <h3 className="text-sm font-medium">
              <Trans id="labels.filing.campaign">Campaign</Trans>
            </h3>
            {filing.campaign ? (
              <LabelChip name={filing.campaign.name} colour={filing.campaign.colour} />
            ) : (
              <p className="text-text-muted">
                <Trans id="labels.filing.no_campaign">No campaign</Trans>
              </p>
            )}
          </>
        )}
      </div>
      <p role="status" className="text-sm text-text-muted">
        {busy ? <Trans id="labels.filing.saving">Saving</Trans> : null}
      </p>
      {failure === null ? null : <Failure error={failure} />}
    </section>
  );
}
