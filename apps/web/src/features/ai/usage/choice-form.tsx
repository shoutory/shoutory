import { Trans, useLingui } from "@lingui/react/macro";
import { useRef, useState } from "react";
import { z } from "zod";
import { request } from "../../../http/client";
import { refusalText } from "../../../i18n/reason-words";
import { Button } from "../../../ui/button";
import { changeCopy, useChange } from "../../../ui/change-actions";
import { isolate } from "../../../ui/dir-text";
import { ErrorPanel } from "../../../ui/error-panel";
import { Select } from "../../../ui/select";
import { useVerdictWords } from "../keys/key-test";
import { aiPath, choiceOf, type Served, type Usage } from "./usage-data";
import { type Models, useModels } from "./use-models";
import { type Offline, SavedLine, useProviderName } from "./words";

interface Draft {
  readonly choice: string;
  readonly model: string;
}

const savedOf = (usage: Usage): Draft => ({
  choice: usage.provider === null ? "" : choiceOf({ provider: usage.provider, server_id: usage.server_id }),
  model: usage.model ?? "",
});

// What the provider answered that trying again will not mend; a key test says the same of them.
const EXPLAINED = ["rejected_key", "blocked_address", "redirect", "bad_answer"] as const;

function ModelsFailed({ name, models, retry }: { name: string; models: Models; retry: () => void }) {
  const words = useVerdictWords(name);
  if (models.status !== "failed") return null;
  const explained = EXPLAINED.find((verdict) => verdict === models.verdict);
  const silent = (
    <Trans id="ai.usage.models_unavailable">{name} did not send its list of models. Try again.</Trans>
  );
  return (
    <div className="flex flex-col items-start gap-2" data-testid="ai-models-failed">
      {/* The provider is blamed only where our own server has no reason of its own. */}
      <p role="alert">{models.error ? refusalText(models.error) : explained ? words[explained] : silent}</p>
      <Button data-testid="ai-models-retry" onPress={retry}>
        <Trans id="system.error.retry">Retry</Trans>
      </Button>
    </div>
  );
}

// The saved model stays in the list even where the provider did not send one.
function ModelField(props: {
  models: Models | undefined;
  kept: string;
  value: string;
  onChange: (model: string) => void;
}) {
  const { t } = useLingui();
  const listed = props.models?.status === "done" ? props.models.models : [];
  const all = props.kept === "" || listed.includes(props.kept) ? listed : [props.kept, ...listed];
  const loading = props.models?.status === "loading";
  return (
    <Select
      label={t({ id: "ai.usage.model", message: "Model" })}
      testId="ai-model"
      value={props.value}
      onChange={props.onChange}
      options={all.map((model) => ({ value: model, label: isolate(model) }))}
      unavailable={all.length === 0}
      {...(loading ? { reason: t({ id: "system.loading", message: "Loading" }) } : {})}
    />
  );
}

interface Props {
  workspace: string;
  usage: Usage;
  offline: Offline;
  saved: () => Promise<void>;
  failed: () => void;
  keyChanges: number;
}

function useChoice({ workspace, usage, saved, failed, keyChanges }: Props) {
  const [draft, setDraft] = useState<Draft | null>(null);
  const [done, setDone] = useState(false);
  const now = draft ?? savedOf(usage);
  const picked: Served | undefined = usage.providers.find((one) => choiceOf(one) === now.choice);
  const { models, retry } = useModels(workspace, picked, keyChanges);
  const action = useChange(async () => {
    if (!picked) return;
    const server = picked.server_id === null ? {} : { server_id: picked.server_id };
    const body = { provider: picked.provider, ...server, model: now.model };
    setDone(false);
    await request(z.unknown(), `${aiPath(workspace)}/provider`, { method: "PUT", body, envelope: false });
    await saved();
    setDraft(null);
    setDone(true);
  }, failed);
  const edit = (next: Draft) => {
    setDraft(next);
    setDone(false);
  };
  return { now, edit, done, picked, models, retry, action };
}

/** The provider and model of the AI features. Nothing is picked for the person. */
export function ChoiceForm(props: Props) {
  const { t } = useLingui();
  const nameOf = useProviderName();
  const choice = useChoice(props);
  const { now, edit, done, picked, models, retry, action } = choice;
  const ready = picked !== undefined && now.model !== "";
  const modelField = useRef<HTMLDivElement>(null);
  // Retry takes itself away with the message, so the focus goes to what it was asked for.
  const askAgain = () => {
    retry();
    modelField.current?.querySelector("button")?.focus();
  };
  const kept = now.choice === savedOf(props.usage).choice ? savedOf(props.usage).model : "";
  return (
    <div className="flex max-w-prose flex-col items-stretch gap-3">
      <Select
        label={t({ id: "ai.usage.provider", message: "Provider for AI features" })}
        testId="ai-provider"
        value={now.choice}
        onChange={(choice) => edit({ choice, model: "" })}
        options={props.usage.providers.map((one) => ({
          value: choiceOf(one),
          label: nameOf(one.provider, one.base_url),
        }))}
      />
      <div ref={modelField}>
        <ModelField
          models={models}
          kept={kept}
          value={now.model}
          onChange={(model) => edit({ choice: now.choice, model })}
        />
      </div>
      {models && picked ? (
        <ModelsFailed name={nameOf(picked.provider, picked.base_url)} models={models} retry={askAgain} />
      ) : null}
      {action.failure ? (
        <ErrorPanel focusOnMount error={action.failure} {...changeCopy(action.failure)} />
      ) : null}
      <div>
        <Button
          data-testid="ai-choice-save"
          busy={action.pending}
          aria-disabled={!ready || !props.offline.online}
          {...props.offline.describes}
          onPress={() => {
            if (ready) void action.run();
          }}
        >
          <Trans id="ai.usage.save">Save provider and model</Trans>
        </Button>
      </div>
      <SavedLine shown={done} testId="ai-choice-saved" />
    </div>
  );
}
