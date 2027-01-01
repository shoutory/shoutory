import { Trans, useLingui } from "@lingui/react/macro";
import { type FormEvent, type ReactNode, useState } from "react";
import { useStepUp } from "../../auth/step-up";
import { ApiError, request } from "../../http/client";
import { useOnline } from "../../shell/offline-banner";
import { Button } from "../../ui/button";
import { isolate } from "../../ui/dir-text";
import { ErrorPanel } from "../../ui/error-panel";
import { keepPlace } from "../../ui/keep-place";
import { Select } from "../../ui/select";
import { TextField } from "../../ui/text-field";
import { type Shortener, shortenerPath, shortenerSchema, verdictSchema } from "./links-data";

// The form of the link shortener settings (T-07). The key is sealed on the server and never shown again, so saving
// always takes a key. A shortener that fails never stops a post: the link stays as written.
interface Fields {
  endpoint: string;
  key: string;
  urlField: string;
  authHeader: string;
  responsePath: string;
}
const START: Fields = {
  endpoint: "",
  key: "",
  urlField: "long_url",
  authHeader: "authorization",
  responsePath: "link",
};
const fieldsOf = (saved: Shortener): Fields =>
  saved.configured
    ? {
        endpoint: saved.endpoint,
        key: "",
        urlField: saved.url_field,
        authHeader: saved.auth_header,
        responsePath: saved.response_path,
      }
    : START;

// A key that cannot work is mended by entering another in the field above, whatever made it so.
function KeyPanel({ testId, title, children }: { testId: string; title: ReactNode; children: ReactNode }) {
  return (
    <div data-testid={testId} className="flex flex-col gap-1">
      <strong>{title}</strong>
      <p>{children}</p>
    </div>
  );
}

const refusedKey = (
  <KeyPanel
    testId="shortener-key-refused"
    title={<Trans id="links.shortener.key_refused.title">The shortener refused the key</Trans>}
  >
    <Trans id="links.shortener.key_refused.body">
      Enter a key the shortener accepts in the field above, then save. Posts keep their long links until then.
    </Trans>
  </KeyPanel>
);

const unusableKey = (
  <KeyPanel
    testId="shortener-key-unusable"
    title={<Trans id="links.shortener.key_unusable.title">The saved key can no longer be read</Trans>}
  >
    <Trans id="links.shortener.key_unusable.body">
      Enter the key again in the field above, then save. Posts keep their long links until then.
    </Trans>
  </KeyPanel>
);

function TestResult({ verdict }: { verdict: string }) {
  if (verdict === "key_refused") return refusedKey;
  if (verdict === "ok") {
    return (
      <p data-testid="shortener-test-ok">
        <Trans id="links.shortener.test.ok">The shortener answered with a link. It is ready to use.</Trans>
      </p>
    );
  }
  const meaning: Record<string, ReactNode> = {
    bad_status: (
      <Trans id="links.shortener.test.bad_status">The shortener refused the request. Check the key.</Trans>
    ),
    bad_path: (
      <Trans id="links.shortener.test.bad_path">
        The answer had no link at the answer path. Check the field and the answer path.
      </Trans>
    ),
    timeout: (
      <Trans id="links.shortener.test.timeout">The shortener did not answer in time. Try again later.</Trans>
    ),
    refused: (
      <Trans id="links.shortener.test.refused">
        This address cannot be reached from here. Use a public https address.
      </Trans>
    ),
  };
  return (
    <div data-testid="shortener-test-failed" className="flex flex-col gap-1">
      <strong>
        <Trans id="links.shortener.test.failed">The test did not get a short link</Trans>
      </strong>
      <p>{meaning[verdict]}</p>
      <p>
        <Trans id="links.shortener.test.safe">
          Posts are still scheduled with their long links while this is not working.
        </Trans>
      </p>
    </div>
  );
}

function useTest(workspace: string) {
  const [busy, setBusy] = useState(false);
  const [verdict, setVerdict] = useState<string | null>(null);
  const [failure, setFailure] = useState<ApiError | null>(null);
  const run = async () => {
    if (busy) return;
    setBusy(true);
    setVerdict(null);
    setFailure(null);
    try {
      const answer = await request(verdictSchema, `${shortenerPath(workspace)}/test`, {
        method: "POST",
        body: {},
      });
      setVerdict(answer.verdict);
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      setFailure(error);
    }
    setBusy(false);
  };
  return { busy, verdict, failure, run, clear: () => setVerdict(null) };
}

function useSave(
  workspace: string,
  saved: Shortener,
  onSaved: (saved: Shortener) => void,
  clear: () => void,
) {
  const online = useOnline();
  const stepUp = useStepUp();
  const [form, setForm] = useState(fieldsOf(saved));
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [failure, setFailure] = useState<ApiError | null>(null);
  const missing = form.endpoint.trim() === "" || form.key === "";
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || !online || missing) return;
    setBusy(true);
    setFailure(null);
    try {
      const answer = await stepUp(() =>
        request(shortenerSchema, shortenerPath(workspace), {
          method: "PUT",
          body: {
            endpoint: form.endpoint.trim(),
            key: form.key,
            url_field: form.urlField.trim(),
            auth_header: form.authHeader,
            response_path: form.responsePath.trim(),
          },
        }),
      );
      onSaved(answer);
      setForm({ ...fieldsOf(answer), key: "" });
      setDone(true);
      clear();
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      setFailure(error);
    }
    setBusy(false);
  };
  const set = (key: keyof Fields) => (value: string) => {
    setForm({ ...form, [key]: value });
    setDone(false);
  };
  return { form, set, busy, done, failure, missing, submit };
}

function Inputs({
  form,
  set,
  configured,
}: {
  form: Fields;
  set: (key: keyof Fields) => (value: string) => void;
  configured: boolean;
}) {
  const { t } = useLingui();
  const bearer = isolate("Authorization: Bearer");
  const apiKey = isolate("X-API-Key");
  return (
    <>
      <TextField
        label={t({ id: "links.shortener.endpoint", message: "Shortener address (https)" })}
        testId="shortener-endpoint"
        placeholder={t({ id: "links.ph.endpoint", message: "https://short.example.com/api/shorten" })}
        value={form.endpoint}
        onChange={set("endpoint")}
        ltr
      />
      <TextField
        label={t({ id: "links.shortener.key", message: "Key" })}
        testId="shortener-key"
        type="password"
        autoComplete="new-password"
        value={form.key}
        onChange={set("key")}
        ltr
      />
      <p className="text-sm text-text-muted">
        {configured ? (
          <Trans id="links.shortener.key.saved">
            A key is saved and is never shown. Enter a key to replace it.
          </Trans>
        ) : (
          <Trans id="links.shortener.key.new">The key is stored sealed and is never shown again.</Trans>
        )}
      </p>
      <Select
        label={t({ id: "links.shortener.auth", message: "How the key is sent" })}
        testId="shortener-auth"
        value={form.authHeader}
        onChange={set("authHeader")}
        options={[
          {
            value: "authorization",
            label: t({ id: "links.shortener.auth.bearer", message: `Send the key in ${bearer}` }),
          },
          {
            value: "x-api-key",
            label: t({ id: "links.shortener.auth.api_key", message: `Send the key in ${apiKey}` }),
          },
        ]}
      />
      <TextField
        label={t({ id: "links.shortener.url_field", message: "Field that holds the long link" })}
        testId="shortener-url-field"
        placeholder={t({ id: "links.ph.url_field", message: "url" })}
        value={form.urlField}
        onChange={set("urlField")}
        ltr
      />
      <TextField
        label={t({ id: "links.shortener.response_path", message: "Where the short link is in the answer" })}
        testId="shortener-response-path"
        placeholder={t({ id: "links.ph.response_path", message: "data.short_url" })}
        value={form.responsePath}
        onChange={set("responsePath")}
        ltr
      />
    </>
  );
}

function TestOutcome({ test }: { test: ReturnType<typeof useTest> }) {
  return (
    <div role="status" aria-live="polite">
      {test.verdict === null ? null : <TestResult verdict={test.verdict} />}
      {test.failure?.details?.reason === "key_unusable" ? (
        unusableKey
      ) : test.failure === null ? null : (
        <ErrorPanel
          error={test.failure}
          what={<Trans id="links.shortener.test_error.what">We could not run the test</Trans>}
        />
      )}
    </div>
  );
}

function Buttons({
  configured,
  save,
  test,
  onDelete,
}: {
  configured: boolean;
  save: ReturnType<typeof useSave>;
  test: ReturnType<typeof useTest>;
  onDelete: () => void;
}) {
  const { t } = useLingui();
  const online = useOnline();
  const offline = online
    ? {}
    : { reason: t({ id: "auth.offline", message: "You are offline. This needs the server." }) };
  return (
    <div className="flex flex-wrap gap-3">
      <Button
        type="submit"
        data-testid="shortener-save"
        busy={save.busy}
        aria-disabled={save.busy || !online || save.missing}
        {...offline}
      >
        <Trans id="links.shortener.save">Save</Trans>
      </Button>
      {configured ? (
        <div ref={keepPlace} className="contents">
          <Button
            data-testid="shortener-test"
            busy={test.busy}
            aria-disabled={test.busy || !online}
            {...offline}
            onPress={() => void test.run()}
          >
            <Trans id="links.shortener.test">Test</Trans>
          </Button>
          <Button data-testid="shortener-delete" onPress={onDelete}>
            <Trans id="links.shortener.delete">Remove shortener</Trans>
          </Button>
        </div>
      ) : null}
    </div>
  );
}

export function ShortenerForm({
  workspace,
  saved,
  onSaved,
  onDelete,
}: {
  workspace: string;
  saved: Shortener;
  onSaved: (saved: Shortener) => void;
  onDelete: () => void;
}) {
  const test = useTest(workspace);
  const save = useSave(workspace, saved, onSaved, test.clear);
  return (
    <form
      onSubmit={(event) => void save.submit(event)}
      className="flex max-w-xl flex-col gap-4"
      data-testid="shortener-form"
    >
      <Inputs form={save.form} set={save.set} configured={saved.configured} />
      <p className="text-sm text-text-muted">
        <Trans id="links.shortener.fail_safe">
          If the shortener fails, the post is still scheduled and keeps its long link.
        </Trans>
      </p>
      {save.failure === null ? null : (
        <ErrorPanel
          focusOnMount
          error={save.failure}
          what={<Trans id="links.shortener.save_failed.what">We could not save the shortener</Trans>}
          meaning={
            save.failure.code === "validation_failed" && !save.failure.details?.reason ? (
              <Trans id="links.shortener.save_failed.meaning">
                Check the address, which must be https with no query, and try again.
              </Trans>
            ) : undefined
          }
        />
      )}
      {save.done ? (
        <p role="status" data-testid="shortener-saved">
          <Trans id="links.shortener.saved">Saved. Press Test to check it.</Trans>
        </p>
      ) : null}
      <Buttons configured={saved.configured} save={save} test={test} onDelete={onDelete} />
      <TestOutcome test={test} />
    </form>
  );
}
