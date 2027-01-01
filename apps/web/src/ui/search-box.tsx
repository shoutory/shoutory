import { useEffect, useId, useState } from "react";
import { Input, Label, Button as PlainButton, SearchField } from "react-aria-components";
import { useNeedsServer, useOnline } from "../shell/offline-banner";

// Read only while offline, so that the box itself asks nothing of the catalogue.
function OfflineReason({ id }: { id: string }) {
  const { reason } = useNeedsServer();
  return (
    <span id={id} className="text-sm text-text-muted">
      {reason}
    </span>
  );
}

interface Props {
  label: string;
  clearLabel: string;
  submitLabel: string;
  testId: string;
  onSearch: (text: string) => void;
  /** The text the search starts with, such as the one an address holds. */
  initial?: string;
  maxLength?: number;
}

/** A search field with its own Search button: the page is asked only when the person submits or clears. */
export function SearchBox({
  label,
  clearLabel,
  submitLabel,
  testId,
  onSearch,
  initial = "",
  maxLength,
}: Props) {
  const [text, setText] = useState(initial);
  // Every search is asked of the server: offline it would only replace the rows on screen with a failure.
  const online = useOnline();
  const reasonId = useId();
  const ask = (value: string) => {
    if (online) onSearch(value.trim());
  };
  // The search changed from outside the field, such as a cleared filter.
  useEffect(() => setText(initial), [initial]);
  // Outside the field: a button inside it takes the field's clear-button behaviour and name.
  return (
    // The reason said while offline takes a line of its own where the row is narrow.
    <div className={`flex max-w-full items-end gap-1${online ? "" : " flex-wrap"}`}>
      <SearchField
        value={text}
        onChange={setText}
        onSubmit={ask}
        onClear={() => ask("")}
        className="flex min-w-0 flex-col gap-2"
      >
        <Label className="text-sm font-medium">{label}</Label>
        {/* The box is as tall as the other controls, border included, so that labels in one row stand level. */}
        <div className="flex min-h-10 pointer-coarse:min-h-11 items-center gap-1 rounded-md border border-border-control bg-surface px-3 outline-offset-2 has-[input:focus-visible]:outline-2 has-[input:focus-visible]:outline-focus">
          <Input
            data-testid={testId}
            dir="auto"
            {...(maxLength === undefined ? {} : { maxLength })}
            className="w-full min-w-0 grow self-stretch bg-transparent text-md outline-none [&::-webkit-search-cancel-button]:hidden"
          />
          {text === "" ? null : (
            <PlainButton
              data-testid={`${testId}-clear`}
              aria-label={clearLabel}
              className="size-6 pointer-coarse:size-11 shrink-0 rounded-full outline-offset-2 focus-visible:outline-2 focus-visible:outline-focus"
            >
              ×
            </PlainButton>
          )}
        </div>
      </SearchField>
      <PlainButton
        data-testid={`${testId}-submit`}
        onPress={() => ask(text)}
        {...(online ? {} : { "aria-disabled": true, "aria-describedby": reasonId })}
        className="min-h-10 pointer-coarse:min-h-11 rounded-md border border-border-control px-3 text-sm font-medium outline-offset-2 focus-visible:outline-2 focus-visible:outline-focus aria-disabled:cursor-not-allowed aria-disabled:bg-surface-2 aria-disabled:text-text-muted"
      >
        {submitLabel}
      </PlainButton>
      {online ? null : <OfflineReason id={reasonId} />}
    </div>
  );
}
