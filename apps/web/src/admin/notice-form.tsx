import { Trans, useLingui } from "@lingui/react/macro";
import { localOf, resolveLocal } from "@shoutory/core/time";
import { useRef, useState } from "react";
import { Form } from "react-aria-components";
import { z } from "zod";
import { readZone } from "../account/prefs";
import { SubmitButton } from "../auth/auth-frame";
import { useStepUp } from "../auth/step-up";
import { request } from "../http/client";
import { changeCopy, useChange } from "../settings/member-actions";
import { useNotice, useUntilItsEnd } from "../shell/notice";
import type { Notice } from "../shell/shell-data";
import { Button } from "../ui/button";
import { ErrorPanel } from "../ui/error-panel";
import { TextArea } from "../ui/text-area";
import { TextField } from "../ui/text-field";
import { useTemporal } from "../zones/zone-pair";
import { cityOf } from "../zones/zone-picker";

const MAX_CHARACTERS = 500;
const LONGEST_MS = 30 * 24 * 60 * 60 * 1000;
const saved = z.object({ notice: z.object({ text: z.string(), ends_at: z.iso.datetime() }).nullable() });

// The instant a wall time in the zone stands for, while it is one the server takes: ahead, and within 30 days.
function endOf(local: string, zone: string): string | null {
  const answer = resolveLocal(local, zone, "automatic");
  if (!answer.ok) return null;
  const ahead = Date.parse(answer.instant) - Date.now();
  return ahead > 0 && ahead <= LONGEST_MS ? answer.instant : null;
}

const localText = (instant: string, zone: string): string => {
  const { date, time } = localOf(instant, zone);
  return `${date}T${time}`;
};

// The fields show the notice that stands, until someone types: what they typed is theirs until they save or remove.
function useDraft(live: Notice, zone: string) {
  const [draft, setDraft] = useState<{ text: string; ends: string } | null>(null);
  const stands = { text: live?.text ?? "", ends: live ? localText(live.ends_at, zone) : "" };
  const type = (change: Partial<typeof stands>) => setDraft((now) => ({ ...(now ?? stands), ...change }));
  return {
    ...(draft ?? stands),
    setText: (text: string) => type({ text }),
    setEnds: (ends: string) => type({ ends }),
    draft,
    // Only what was sent is given up: words typed while it was on its way stay.
    sent: (given: typeof draft) => setDraft((now) => (now === given ? null : now)),
  };
}

// The fields, what was last done with them, and the two writes.
function useNoticeForm(zone: string) {
  const { notice, set } = useNotice();
  const live = useUntilItsEnd(notice);
  const stepUp = useStepUp();
  const { text, ends, setText, setEnds, draft, sent } = useDraft(live, zone);
  const textField = useRef<HTMLTextAreaElement>(null);
  const [outOfRange, setOutOfRange] = useState(false);
  const [done, setDone] = useState<"saved" | "removed" | null>(null);
  const write = async (body: object): Promise<void> => {
    const path = "/api/v1/admin/notice";
    const answer = await stepUp(() => request(saved, path, { method: "PUT", body }));
    set(answer.notice);
  };
  const save = useChange(async () => {
    const endsAt = endOf(ends, zone);
    setOutOfRange(endsAt === null);
    if (endsAt === null) return;
    await write({ text, ends_at: endsAt });
    // The server may have cleaned the words: the field shows what everyone reads.
    sent(draft);
    setDone("saved");
  });
  const remove = useChange(async () => {
    await write({ text: "" });
    sent(draft);
    setDone("removed");
    // The button leaves with the notice.
    textField.current?.focus();
  });
  const submit = () => {
    setDone(null);
    void save.run();
  };
  const takeDown = () => {
    setDone(null);
    void remove.run();
  };
  const fields = { text, setText, ends, setEnds, textField, outOfRange, done };
  return { ...fields, shown: live !== null, save, remove, submit, takeDown };
}

type State = ReturnType<typeof useNoticeForm>;

function Fields({ form, zone }: { form: State; zone: string }) {
  const { t, i18n } = useLingui();
  const city = cityOf(zone, i18n.locale === "ar" ? "ar" : "en");
  return (
    <>
      <TextArea
        label={t({ id: "admin.notice.text", message: "Words of the notice" })}
        testId="notice-text"
        inputRef={form.textField}
        rows={2}
        isRequired
        maxLength={MAX_CHARACTERS}
        value={form.text}
        onChange={form.setText}
      />
      <TextField
        label={t({ id: "admin.notice.ends", message: `Shows until (Time zone: ${city})` })}
        testId="notice-ends"
        type="datetime-local"
        ltr
        isRequired
        value={form.ends}
        onChange={form.setEnds}
        {...(form.outOfRange
          ? {
              errorMessage: t({
                id: "admin.notice.out_of_range",
                message: "Pick a time ahead, within the next 30 days.",
              }),
            }
          : {})}
      />
    </>
  );
}

function Outcome({ form }: { form: State }) {
  const failure = form.save.failure ?? form.remove.failure;
  return (
    <>
      <p role="status">
        {form.done === "saved" ? (
          <Trans id="admin.notice.saved">Everyone signed in sees it now.</Trans>
        ) : null}
        {form.done === "removed" ? <Trans id="admin.notice.removed">The notice is gone.</Trans> : null}
      </p>
      {failure ? <ErrorPanel focusOnMount error={failure} {...changeCopy(failure)} /> : null}
    </>
  );
}

function Ready() {
  const zone = readZone();
  const form = useNoticeForm(zone);
  return (
    <Form
      onSubmit={(event) => {
        event.preventDefault();
        form.submit();
      }}
      className="flex max-w-prose flex-col gap-3"
    >
      <Fields form={form} zone={zone} />
      <div className="flex flex-wrap items-center gap-3">
        <SubmitButton
          testId="notice-save"
          className="bg-surface text-text"
          pending={form.save.pending}
          online={form.save.online}
        >
          <Trans id="admin.notice.save">Show to everyone</Trans>
        </SubmitButton>
        {form.shown ? (
          <Button
            data-testid="notice-clear"
            className="bg-surface text-text"
            busy={form.remove.pending}
            aria-disabled={form.remove.pending || !form.remove.online}
            onPress={form.takeDown}
          >
            <Trans id="admin.notice.remove">Remove the notice</Trans>
          </Button>
        ) : null}
      </div>
      <Outcome form={form} />
    </Form>
  );
}

/** The one notice to everyone signed in, to warn them before the service stops for a while. */
export function NoticeForm() {
  const ready = useTemporal();
  return (
    <section data-testid="notice-form" aria-labelledby="notice-title" className="flex flex-col gap-3">
      <h2 id="notice-title" className="font-heading text-xl">
        <Trans id="admin.notice.title">Notice to everyone</Trans>
      </h2>
      <p className="max-w-prose text-text-muted">
        <Trans id="admin.notice.what">
          One line at the top of the app for everyone signed in, until the time you give. Use it before a step
          that stops the service.
        </Trans>
      </p>
      {ready ? <Ready /> : null}
    </section>
  );
}
