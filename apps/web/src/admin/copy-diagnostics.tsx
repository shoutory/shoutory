import { Trans, useLingui } from "@lingui/react/macro";
import { useState } from "react";
import { Button } from "../ui/button";
import { diagnosticsOf } from "./diagnostics";
import type { Monitoring } from "./monitoring-answer";

// A page served without TLS has no clipboard, and a browser may refuse it: the text is then shown to copy by hand.
export async function put(text: string): Promise<boolean> {
  if (!navigator.clipboard) return false;
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch (error) {
    if (!(error instanceof DOMException)) throw error;
    return false;
  }
}

export function CopyDiagnostics({ answer }: { answer: Monitoring }) {
  const { t } = useLingui();
  const [result, setResult] = useState<{ text: string; copied: boolean } | null>(null);
  const copy = async () => {
    const text = diagnosticsOf(answer);
    setResult({ text, copied: await put(text) });
  };
  return (
    <>
      <Button rank="primary" onPress={() => void copy()}>
        <Trans id="admin.monitoring.copy">Copy diagnostics</Trans>
      </Button>
      <p role="status" className="basis-full text-sm empty:hidden">
        {result?.copied ? (
          <Trans id="admin.monitoring.copied">
            Copied. It holds versions, figures and codes, with no name, address or secret.
          </Trans>
        ) : null}
        {result && !result.copied ? (
          <Trans id="admin.monitoring.copy_by_hand">
            The browser did not copy it. Select the text below and copy it.
          </Trans>
        ) : null}
      </p>
      {result && !result.copied ? (
        <textarea
          readOnly
          dir="ltr"
          rows={12}
          value={result.text}
          aria-label={t({ id: "admin.monitoring.diagnostics", message: "Diagnostics" })}
          className="basis-full rounded-md border border-border-control bg-surface p-3 font-mono text-sm"
        />
      ) : null}
    </>
  );
}
