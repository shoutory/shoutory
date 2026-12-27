import { plural } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { useState } from "react";
import { z } from "zod";
import { request } from "../../http/client";
import { formatNumber } from "../../i18n/i18n";
import { Button } from "../../ui/button";
import { ConfirmChange } from "../../ui/change-actions";
import { DirText } from "../../ui/dir-text";
import { useFormatPrefs } from "../../ui/localized";

const changed = z.object({ id: z.string() });

function useNeededSteps(steps: readonly number[]): string | null {
  const { i18n, t } = useLingui();
  const prefs = useFormatPrefs();
  if (steps.length === 0) return null;
  const count = steps.length;
  const list = new Intl.ListFormat(i18n.locale).format(steps.map((step) => formatNumber(step, prefs)));
  return t({
    id: "share_links.contact.needed_steps",
    message: plural(count, {
      one: `Without them, approval step ${list} has too few people. Posts sent for approval will be refused until the policy has somebody else.`,
      other: `Without them, approval steps ${list} have too few people. Posts sent for approval will be refused until the policy has somebody else.`,
    }),
  });
}

/** Turns a contact off or back on, after saying what that ends and what stays. */
export function ContactStatus({
  workspaceId,
  contact,
  onChanged,
}: {
  workspaceId: string;
  contact: {
    readonly id: string;
    readonly email: string;
    readonly status: string;
    /** The steps of the approval policy that would have too few people without this contact. */
    readonly needed_in_steps: readonly number[];
  };
  onChanged: () => void;
}) {
  const needed = useNeededSteps(contact.needed_in_steps);
  const [asking, setAsking] = useState(false);
  const off = contact.status === "disabled";
  const { email } = contact;
  const run = async () => {
    const action = off ? "enable" : "disable";
    await request(changed, `/api/v1/workspaces/${workspaceId}/portal/contacts/${contact.id}/${action}`, {
      method: "POST",
    });
  };
  const label = off ? (
    <Trans id="share_links.contact.enable">Enable</Trans>
  ) : (
    <Trans id="share_links.contact.disable">Disable</Trans>
  );
  return (
    <>
      <Button data-testid={off ? "contact-enable" : "contact-disable"} onPress={() => setAsking(true)}>
        {label}
      </Button>
      <ConfirmChange
        title={
          off ? (
            <Trans id="share_links.contact.enable_title">
              Enable <DirText dir="ltr">{email}</DirText>?
            </Trans>
          ) : (
            <Trans id="share_links.contact.disable_title">
              Disable <DirText dir="ltr">{email}</DirText>?
            </Trans>
          )
        }
        label={label}
        confirmId="contact-confirm"
        isOpen={asking}
        onClose={() => setAsking(false)}
        run={run}
        onDone={onChanged}
      >
        {off ? (
          <Trans id="share_links.contact.enable_body">
            You can send them a link again. No earlier link comes back.
          </Trans>
        ) : (
          <>
            <Trans id="share_links.contact.disable_body">
              Their review links stop working at once, and a review that waits only for them ends. Share links
              stay open, because they name no contact: revoke those under Shared links.
            </Trans>
            {needed ? <span className="mt-2 block">{needed}</span> : null}
          </>
        )}
      </ConfirmChange>
    </>
  );
}
