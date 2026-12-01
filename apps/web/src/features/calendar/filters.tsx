import { useLingui } from "@lingui/react/macro";
import { z } from "zod";
import { useLoad } from "../../account/use-load";
import { requestPages } from "../../http/client";
import { isolate } from "../../ui/dir-text";
import { Select } from "../../ui/select";
import { channelSchema } from "../channels/channel-facts";
import { NarrowFilters } from "../labels/narrow-filters";
import { GROUP_KEYS, type StatusGroup } from "./status-groups";

// What the address holds: one of each filter, since the screen offers one choice per list.
export interface ChosenFilters {
  readonly status: StatusGroup | null;
  readonly channel: string | null;
  readonly label: string | null;
  readonly campaign: string | null;
  readonly kind: string | null;
}

export const NO_CHOICE: ChosenFilters = {
  status: null,
  channel: null,
  label: null,
  campaign: null,
  kind: null,
};
export const isFiltered = (chosen: ChosenFilters): boolean =>
  Object.values(chosen).some((one) => one !== null);

const ANY = "any";
const channelList = z.array(channelSchema);

function useStatusOptions() {
  const { t } = useLingui();
  const names: Record<StatusGroup, string> = {
    scheduled: t({ id: "calendar.status.scheduled", message: "Scheduled" }),
    draft: t({ id: "calendar.status.draft", message: "Draft" }),
    published: t({ id: "calendar.status.published", message: "Published" }),
    attention: t({ id: "calendar.status.attention", message: "Needs attention" }),
  };
  return [
    { value: ANY, label: t({ id: "calendar.status.all", message: "All" }) },
    ...GROUP_KEYS.map((group) => ({ value: group, label: names[group] })),
  ];
}

function useKindOptions(kinds: readonly string[]) {
  const { t } = useLingui();
  const names: Record<string, string> = {
    user: t({ id: "calendar.author.user", message: "People" }),
    service: t({ id: "calendar.author.service", message: "Automations" }),
  };
  return [
    { value: ANY, label: t({ id: "calendar.author.any", message: "Anyone" }) },
    ...kinds.map((kind) => ({ value: kind, label: names[kind] ?? kind })),
  ];
}

/**
 * The calendar's filters: status group, channel, label, campaign and who made the post. The author choice shows only
 * when the answer holds more than one kind, and stays while one is chosen so a person can always clear it.
 */
export function CalendarFilters({
  workspace,
  chosen,
  kinds,
  onChange,
}: {
  workspace: string;
  chosen: ChosenFilters;
  /** The author kinds of the items of the current answer. */
  kinds: readonly string[];
  onChange: (next: ChosenFilters) => void;
}) {
  const { t } = useLingui();
  const channels = useLoad(
    channelList,
    `/api/v1/workspaces/${workspace}/channels?limit=100`,
    0,
    requestPages,
  );
  const statusOptions = useStatusOptions();
  const shownKinds = chosen.kind !== null && !kinds.includes(chosen.kind) ? [...kinds, chosen.kind] : kinds;
  const kindOptions = useKindOptions(shownKinds);
  return (
    <div className="flex flex-wrap items-end gap-3" data-testid="calendar-filters">
      <Select
        testId="calendar-filter-status"
        label={t({ id: "calendar.filter.status", message: "Status" })}
        value={chosen.status ?? ANY}
        onChange={(value) => onChange({ ...chosen, status: GROUP_KEYS.find((one) => one === value) ?? null })}
        options={statusOptions}
      />
      {channels.state.status === "done" && channels.state.data.length > 0 ? (
        <Select
          testId="calendar-filter-channel"
          label={t({ id: "calendar.filter.channel", message: "Channel" })}
          value={chosen.channel ?? ANY}
          onChange={(value) => onChange({ ...chosen, channel: value === ANY ? null : value })}
          options={[
            { value: ANY, label: t({ id: "calendar.filter.any_channel", message: "Any channel" }) },
            ...channels.state.data.map((one) => ({
              value: one.id,
              label: isolate(one.nickname ?? one.display_name),
            })),
          ]}
        />
      ) : null}
      <NarrowFilters
        workspace={workspace}
        narrow={{ label: chosen.label, campaign: chosen.campaign }}
        onChange={(next) => onChange({ ...chosen, ...next })}
      />
      {shownKinds.length > 1 || chosen.kind !== null ? (
        <Select
          testId="calendar-filter-author"
          label={t({ id: "calendar.filter.author", message: "Made by" })}
          value={chosen.kind ?? ANY}
          onChange={(value) => onChange({ ...chosen, kind: value === ANY ? null : value })}
          options={kindOptions}
        />
      ) : null}
    </div>
  );
}
