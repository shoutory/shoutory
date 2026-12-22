import { Trans, useLingui } from "@lingui/react/macro";
import { Checkbox, CheckboxGroup, Label } from "react-aria-components";
import { z } from "zod";
import { useLoad } from "../../../account/use-load";
import { requestPages } from "../../../http/client";
import { Listed } from "../../../settings/member-actions";
import { Box } from "../../../ui/box";
import { Button } from "../../../ui/button";
import { DirText } from "../../../ui/dir-text";
import { EVENT_NAMES, type EventType, eventTypeSchema, eventTypesPath, GROUP_NAMES } from "./webhooks-data";

const listSchema = z.array(eventTypeSchema);
const readAll = (_schema: z.ZodType<EventType[]>, path: string) => requestPages(listSchema, path);

function Group({
  group,
  events,
  value,
  onChange,
}: {
  group: string;
  events: readonly EventType[];
  value: readonly string[];
  onChange: (next: string[]) => void;
}) {
  const { i18n } = useLingui();
  const names = events.map((event) => event.name);
  const title = GROUP_NAMES[group as keyof typeof GROUP_NAMES];
  return (
    <CheckboxGroup
      value={value.filter((name) => names.includes(name))}
      onChange={(next) => onChange([...value.filter((name) => !names.includes(name)), ...next])}
      className="flex flex-col gap-1"
    >
      <Label className="text-sm text-text-muted">{title ? i18n._(title) : group}</Label>
      {events.map((event) => {
        const label = EVENT_NAMES[event.name as keyof typeof EVENT_NAMES];
        return (
          <Checkbox
            key={event.name}
            value={event.name}
            data-testid={`webhook-event-${event.name}`}
            className="group flex min-h-6 pointer-coarse:min-h-11 items-center gap-3 outline-none"
          >
            <Box />
            <span>
              {label ? i18n._(label) : event.name}{" "}
              <span className="text-sm text-text-muted">
                <DirText dir="ltr">{event.name}</DirText>
              </span>
            </span>
          </Checkbox>
        );
      })}
    </CheckboxGroup>
  );
}

// The list of events the server offers, grouped by area. Selecting all stores the names that exist now.
export function EventPicker({
  workspace,
  value,
  onChange,
}: {
  workspace: string;
  value: readonly string[];
  onChange: (names: string[]) => void;
}) {
  const { state, reload } = useLoad(listSchema, eventTypesPath(workspace), 0, readAll);
  return (
    <fieldset className="flex flex-col gap-3" data-testid="webhook-events">
      <legend className="text-sm font-medium">
        <Trans id="webhooks.events.label">Events to send</Trans>
      </legend>
      <Listed state={state} reload={reload} shape="cards" reserve="min-h-56">
        {(events) => (
          <>
            <Button
              data-testid="webhook-select-all"
              onPress={() => onChange(events.map((event) => event.name))}
              className="self-start"
            >
              <Trans id="webhooks.events.select_all">Select all current events</Trans>
            </Button>
            <p className="text-sm text-text-muted">
              <Trans id="webhooks.events.later">Events added later are not sent until you choose them.</Trans>
            </p>
            {Object.entries(Object.groupBy(events, (event) => event.group)).map(([group, list]) => (
              <Group key={group} group={group} events={list ?? []} value={value} onChange={onChange} />
            ))}
          </>
        )}
      </Listed>
    </fieldset>
  );
}
