import { Trans } from "@lingui/react/macro";
import type { ReactNode } from "react";
import { Button } from "./button";
import { Icon, type IconName } from "./icon";

interface Props {
  kind: "first-use" | "filtered-out" | "cleared";
  title: ReactNode;
  children?: ReactNode;
  action?: { label: string; onPress: () => void; testId?: string };
  onClearFilters?: () => void;
}

const MARKS: Record<Props["kind"], IconName> = {
  "first-use": "empty",
  "filtered-out": "nothing-found",
  cleared: "done",
};

/** What a page says where it has nothing to list: a mark, a title, one line and one button, in the middle. */
export function EmptyState(props: Props) {
  return (
    <section
      data-kind={props.kind}
      className="mx-auto flex max-w-lg flex-col items-center gap-3 py-12 text-center"
    >
      <span className="text-text-muted">
        <Icon name={MARKS[props.kind]} size={24} />
      </span>
      <h2 className="font-heading text-lg font-semibold">{props.title}</h2>
      {props.children ? <p className="text-text-muted">{props.children}</p> : null}
      {props.kind === "first-use" && props.action ? (
        <Button data-testid={props.action.testId} onPress={props.action.onPress}>
          {props.action.label}
        </Button>
      ) : null}
      {props.kind === "filtered-out" && props.onClearFilters ? (
        <Button onPress={props.onClearFilters}>
          <Trans id="system.empty.clear_filters">Clear filters</Trans>
        </Button>
      ) : null}
    </section>
  );
}
