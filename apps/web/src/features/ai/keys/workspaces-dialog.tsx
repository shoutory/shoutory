import { Trans } from "@lingui/react/macro";
import { useRef, useState } from "react";
import { Checkbox, CheckboxGroup, Label } from "react-aria-components";
import { z } from "zod";
import { useStepUp } from "../../../auth/step-up";
import { ApiError, outcomeUnknown, request } from "../../../http/client";
import type { Workspace } from "../../../shell/shell-data";
import { Box } from "../../../ui/box";
import { ConfirmChange } from "../../../ui/change-actions";
import { DirText } from "../../../ui/dir-text";
import { UNCONFIRMED } from "../../../ui/unconfirmed";
import type { KeyRow } from "./keys-data";
import { useOfflineWords } from "./offline-line";

// What the server serves now, kept up with each write, so that a second save asks only for what is still different.
function useServing(at: string, held: readonly string[]) {
  const stepUp = useStepUp();
  const [writing, setWriting] = useState(false);
  const applied = useRef(new Set(held));
  // A write may have been made before one failed, so the list is read again when the dialog closes.
  const stale = useRef(false);
  const write = async (method: "PUT" | "DELETE", workspace: string) => {
    stale.current = true;
    const options = { method, envelope: false } as const;
    try {
      await stepUp(() => request(z.unknown(), `${at}/${workspace}`, options));
    } catch (error) {
      // Already not served: what a removal was for.
      if (!(method === "DELETE" && error instanceof ApiError && error.state === "not_found")) throw error;
    }
    if (method === "PUT") applied.current.add(workspace);
    else applied.current.delete(workspace);
  };
  const apply = async (chosen: readonly string[]) => {
    setWriting(true);
    try {
      for (const id of chosen.filter((one) => !applied.current.has(one))) await write("PUT", id);
      for (const id of [...applied.current].filter((one) => !chosen.includes(one))) await write("DELETE", id);
    } finally {
      setWriting(false);
    }
  };
  return { writing, apply, stale: () => stale.current };
}

/** Sets which workspaces one organization key serves: one write for each box that changed. */
export function WorkspacesDialog({
  base,
  row,
  workspaces,
  onClose,
  onChanged,
}: {
  base: string;
  row: KeyRow;
  workspaces: readonly Workspace[];
  onClose: () => void;
  onChanged: () => void;
}) {
  const [chosen, setChosen] = useState<string[]>([...row.workspace_ids]);
  const served = useServing(`${base}/${row.id}/workspaces`, row.workspace_ids);
  const offered = workspaces.filter((one) => one.archived_at === null || row.workspace_ids.includes(one.id));
  const offlineReason = useOfflineWords();
  return (
    <ConfirmChange
      offlineReason={offlineReason}
      title={<Trans id="ai.keys.choose_workspaces">Choose workspaces</Trans>}
      label={<Trans id="ai.keys.save_workspaces">Save choice</Trans>}
      form
      isOpen
      locked={served.writing}
      onClose={() => {
        onClose();
        if (served.stale()) onChanged();
      }}
      copyFor={(error) => (outcomeUnknown(error) ? UNCONFIRMED : undefined)}
      run={() => served.apply(chosen)}
    >
      <CheckboxGroup
        value={chosen}
        onChange={setChosen}
        isReadOnly={served.writing}
        className="flex flex-col gap-1"
      >
        <Label className="text-sm font-medium">
          <Trans id="ai.keys.choose_help">Workspaces you do not choose cannot use this key.</Trans>
        </Label>
        {offered.map((workspace) => (
          <Checkbox
            key={workspace.id}
            value={workspace.id}
            className="group flex min-h-6 pointer-coarse:min-h-11 items-center gap-3 outline-none"
          >
            <Box />
            <DirText>{workspace.name}</DirText>
          </Checkbox>
        ))}
      </CheckboxGroup>
    </ConfirmChange>
  );
}
