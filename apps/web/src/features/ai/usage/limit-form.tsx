import { Trans, useLingui } from "@lingui/react/macro";
import { useRef, useState } from "react";
import { z } from "zod";
import { request } from "../../../http/client";
import { Button } from "../../../ui/button";
import { changeCopy, useChange } from "../../../ui/change-actions";
import { ErrorPanel } from "../../../ui/error-panel";
import { TextField } from "../../../ui/text-field";
import { aiPath, dollarsOf, limitText, MAX_CAP, MIN_CAP, parseLimit, type Usage } from "./usage-data";
import { type Offline, SavedLine, useMoney } from "./words";

interface Props {
  workspace: string;
  usage: Usage;
  offline: Offline;
  saved: () => Promise<void>;
  failed: () => void;
}

function useLimit({ workspace, usage, saved, failed }: Props) {
  const [typed, setTyped] = useState<string | null>(null);
  const [refused, setRefused] = useState(false);
  const [done, setDone] = useState(false);
  const field = useRef<HTMLInputElement>(null);
  const text = typed ?? limitText(usage.daily_credit_cap);
  const action = useChange(async () => {
    const credits = parseLimit(text);
    if (credits === null) return;
    setDone(false);
    await request(z.unknown(), `${aiPath(workspace)}/limit`, {
      method: "PUT",
      body: { daily_credit_cap: credits },
      envelope: false,
    });
    await saved();
    setTyped(null);
    setDone(true);
  }, failed);
  const change = (next: string) => {
    setTyped(next);
    setRefused(false);
    setDone(false);
  };
  const save = () => {
    if (parseLimit(text) !== null) void action.run();
    else {
      setRefused(true);
      field.current?.focus();
    }
  };
  return { text, change, save, refused, done, field, action };
}

/** The daily limit in US dollars. */
export function LimitForm(props: Props) {
  const { t } = useLingui();
  const money = useMoney();
  const limit = useLimit(props);
  const { text, change, save, refused, done, field, action } = limit;
  const whole = { minimumFractionDigits: 0 };
  const min = money(dollarsOf(MIN_CAP), whole);
  const max = money(dollarsOf(MAX_CAP), whole);
  return (
    <form
      className="flex max-w-prose flex-col gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (props.offline.online && !action.pending) save();
      }}
    >
      <TextField
        label={t({ id: "ai.usage.cap", message: "Daily limit (US dollars)" })}
        testId="ai-limit"
        inputRef={field}
        inputMode="decimal"
        ltr
        value={text}
        onChange={change}
        {...(refused
          ? {
              errorMessage: t({
                id: "ai.usage.cap_range",
                message: `Enter an amount from ${min} to ${max}.`,
              }),
            }
          : {})}
      />
      {action.failure ? (
        <ErrorPanel focusOnMount error={action.failure} {...changeCopy(action.failure)} />
      ) : null}
      <div>
        <Button type="submit" data-testid="ai-limit-save" busy={action.pending} {...props.offline.describes}>
          <Trans id="ai.usage.save_cap">Save limit</Trans>
        </Button>
      </div>
      <SavedLine shown={done} testId="ai-limit-saved" />
    </form>
  );
}
