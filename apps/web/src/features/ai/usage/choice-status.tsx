import { Trans } from "@lingui/react/macro";
import { choiceOf, type Usage } from "./usage-data";
import { useProviderName } from "./words";

/** What the saved choice means today: whose key it uses, or what is missing before it works. */
export function ChoiceStatus({ usage }: { usage: Usage }) {
  const nameOf = useProviderName();
  if (usage.provider === null) {
    if (usage.providers.length === 0) return <Trans id="ai.usage.no_key">Add a key first.</Trans>;
    return <Trans id="ai.usage.choose">Choose a provider and a model to use AI features.</Trans>;
  }
  const name = nameOf(usage.provider, usage.base_url);
  const chosen = choiceOf({ provider: usage.provider, server_id: usage.server_id });
  const served = usage.providers.find((one) => choiceOf(one) === chosen);
  if (!served)
    return (
      <Trans id="ai.usage.provider_no_key">
        No key for {name} is left. Add one or choose another provider.
      </Trans>
    );
  return served.source === "org" ? (
    <Trans id="ai.usage.key_org">This workspace uses the organization's key for {name}.</Trans>
  ) : (
    <Trans id="ai.usage.key_workspace">This workspace uses its own key for {name}.</Trans>
  );
}
