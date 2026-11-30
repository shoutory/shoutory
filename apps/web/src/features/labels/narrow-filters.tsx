import { Trans, useLingui } from "@lingui/react/macro";
import { z } from "zod";
import { useLoad } from "../../account/use-load";
import { isolate } from "../../ui/dir-text";
import { Select } from "../../ui/select";
import { campaignSchema } from "../campaigns/campaign-data";
import { labelSchema } from "./label-data";

// The label and the campaign a post list is narrowed to, each one id; the server also takes several.
export interface Narrow {
  label: string | null;
  campaign: string | null;
}

const ANY = "any";
const labelList = z.array(labelSchema);
const campaignList = z.array(campaignSchema);

/**
 * Two choices beside the status filter. The lists are read once with the page; if one cannot be read, that choice is
 * left out and the page says so, and the rest of the list works as it did.
 */
export function NarrowFilters({
  workspace,
  narrow,
  onChange,
}: {
  workspace: string;
  narrow: Narrow;
  onChange: (next: Narrow) => void;
}) {
  const { t } = useLingui();
  const base = `/api/v1/workspaces/${workspace}`;
  const labels = useLoad(labelList, `${base}/labels`);
  // Archived campaigns stay choosable here, so the posts of a finished campaign can still be found.
  const campaigns = useLoad(campaignList, `${base}/campaigns?archived=true`);
  const failed = labels.state.status === "failed" || campaigns.state.status === "failed";
  return (
    <>
      {labels.state.status === "done" && labels.state.data.length > 0 ? (
        <Select
          testId="posts-filter-label"
          label={t({ id: "posts.filter.label_of", message: "Label" })}
          value={narrow.label ?? ANY}
          onChange={(value) => onChange({ ...narrow, label: value === ANY ? null : value })}
          options={[
            { value: ANY, label: t({ id: "posts.filter.any_label", message: "Any label" }) },
            ...labels.state.data.map((one) => ({ value: one.id, label: isolate(one.name) })),
          ]}
        />
      ) : null}
      {campaigns.state.status === "done" && campaigns.state.data.length > 0 ? (
        <Select
          testId="posts-filter-campaign"
          label={t({ id: "posts.filter.campaign_of", message: "Campaign" })}
          value={narrow.campaign ?? ANY}
          onChange={(value) => onChange({ ...narrow, campaign: value === ANY ? null : value })}
          options={[
            { value: ANY, label: t({ id: "posts.filter.any_campaign", message: "Any campaign" }) },
            ...campaigns.state.data.map((one) => ({ value: one.id, label: isolate(one.name) })),
          ]}
        />
      ) : null}
      {failed ? (
        <p data-testid="posts-filter-failed" role="status" className="text-sm text-text-muted">
          <Trans id="posts.filter.unavailable">The label and campaign filters could not be loaded.</Trans>
        </p>
      ) : null}
    </>
  );
}
