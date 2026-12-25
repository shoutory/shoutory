import { Trans, useLingui } from "@lingui/react/macro";
import { useCauseName, useCauseWords } from "./cause-words";
import type { Cause } from "./causes";
import type { Monitoring } from "./monitoring-answer";
import { Missing, Section } from "./monitoring-figures";

// Read after the causes themselves, so a check that did not run is never taken for one that found nothing.
function Unchecked({ codes }: { codes: readonly string[] }) {
  const nameOf = useCauseName();
  const { i18n } = useLingui();
  if (codes.length === 0) return null;
  const list = new Intl.ListFormat(i18n.locale, { type: "unit" }).format(codes.map(nameOf));
  return (
    <p>
      <Trans id="admin.monitoring.unchecked">These could not be checked: {list}.</Trans>
    </p>
  );
}

function CauseList({ causes, compose }: { causes: readonly Cause[]; compose: boolean }) {
  const wordsOf = useCauseWords(compose);
  return (
    <ul className="flex flex-col gap-3">
      {causes.map((cause) => {
        const words = wordsOf(cause);
        return (
          <li
            key={`${cause.cause}:${cause.provider_id ?? ""}`}
            className="rounded-md border-s-4 border-danger bg-danger-bg px-4 py-3"
          >
            <p className="font-medium">{words.what}</p>
            <p className="text-sm">
              <Trans id="admin.monitoring.first_step">First step: {words.step}</Trans>
            </p>
          </li>
        );
      })}
    </ul>
  );
}

export function CausesSection({ causes, compose }: { causes: Monitoring["causes"]; compose: boolean }) {
  const { list, unavailable, as_of } = causes;
  const quiet = list?.length === 0 && unavailable.length === 0;
  return (
    <Section
      id="causes"
      title={<Trans id="admin.monitoring.needs_you">Needs you</Trans>}
      asOf={as_of}
      summary={quiet ? <Trans id="admin.monitoring.nothing">Nothing needs you.</Trans> : null}
    >
      {list === null ? (
        <p>
          <Trans id="admin.monitoring.causes_unread">
            The causes could not be read, so this page cannot say whether something needs you.
          </Trans>{" "}
          <Missing />
        </p>
      ) : null}
      {list !== null && list.length > 0 ? <CauseList causes={list} compose={compose} /> : null}
      <Unchecked codes={unavailable} />
    </Section>
  );
}
