import { Trans, useLingui } from "@lingui/react/macro";
import { useState } from "react";
import { Link } from "react-router";
import { z } from "zod";
import { authCopy } from "../auth/auth-copy";
import {
  ProviderButton,
  readBare,
  type SocialProvider,
  useProviderRedirect,
  useSocialProviders,
} from "../auth/social";
import { useStepUp } from "../auth/step-up";
import { request } from "../http/client";
import { ConfirmChange } from "../settings/member-actions";
import { Button } from "../ui/button";
import { DirText } from "../ui/dir-text";
import { ErrorPanel } from "../ui/error-panel";
import { LoadingStatus } from "../ui/loading-status";
import { LocalizedDateTime } from "../ui/localized";
import { readZone } from "./prefs";
import { useLoad } from "./use-load";

export const linked = z.object({
  accounts: z.array(z.object({ id: z.string(), provider: z.string(), linked_at: z.string() })),
  can_unlink: z.boolean(),
});
type Linked = z.infer<typeof linked>["accounts"][number];
const removed = z.object({ status: z.boolean() });

const REFUSED_BY_REASON = {
  last_method: {
    what: <Trans id="account.social.last_method.what">This is your only way to sign in</Trans>,
    meaning: (
      <Trans id="account.social.last_method.meaning">
        Set a password or link another provider first. Nothing was changed.
      </Trans>
    ),
  },
  not_unlinkable: {
    what: <Trans id="account.social.not_unlinkable.what">That sign-in method cannot be removed</Trans>,
    meaning: <Trans id="account.social.not_unlinkable.meaning">Nothing was changed.</Trans>,
  },
} as const;

function Unlink({
  account,
  name,
  allowed,
  onDone,
}: {
  account: Linked;
  name: string;
  allowed: boolean;
  onDone: () => void;
}) {
  const { t } = useLingui();
  const stepUp = useStepUp();
  const [open, setOpen] = useState(false);
  const reason = t({
    id: "account.social.only_method",
    message: "This is your only way to sign in. Set a password or link another provider first.",
  });
  return (
    <>
      <Button
        data-testid={`unlink-${account.provider}`}
        aria-disabled={!allowed}
        {...(allowed ? {} : { reason })}
        onPress={() => setOpen(true)}
      >
        <Trans id="account.social.unlink">Remove</Trans>
      </Button>
      <ConfirmChange
        title={
          <Trans id="account.social.unlink_title">
            Remove <DirText>{name}</DirText> sign-in
          </Trans>
        }
        label={<Trans id="account.social.unlink_confirm">Remove sign-in</Trans>}
        isOpen={open}
        onClose={() => setOpen(false)}
        onDone={onDone}
        copyFor={(error) => REFUSED_BY_REASON[error.details?.reason as keyof typeof REFUSED_BY_REASON]}
        run={async () => {
          await stepUp(() =>
            request(removed, "/api/auth/social/unlink", {
              method: "POST",
              body: { accountId: account.id },
              envelope: false,
            }),
          );
        }}
      >
        <Trans id="account.social.unlink_body">
          You will no longer be able to sign in with <DirText>{name}</DirText>. Your account, your data and
          your other ways to sign in stay as they are.
        </Trans>
      </ConfirmChange>
    </>
  );
}

function LinkOthers({ providers }: { providers: SocialProvider[] }) {
  const stepUp = useStepUp();
  const link = useProviderRedirect("/api/auth/social/link", "/account/security?linked=1", stepUp);
  if (providers.length === 0) return null;
  return (
    <div className="flex flex-col items-start gap-3">
      {providers.map((provider) => (
        <ProviderButton
          key={provider.id}
          provider={provider}
          busy={link.busy === provider.id}
          unavailable={link.busy !== null || !link.online}
          onPress={() => void link.go(provider.id)}
          kind="link"
        />
      ))}
      {link.failure ? (
        <ErrorPanel focusOnMount error={link.failure} {...authCopy("link", link.failure)} />
      ) : null}
    </div>
  );
}

export function LinkedAccounts() {
  const { t } = useLingui();
  const accounts = useLoad(linked, "/api/auth/social/accounts", 0, readBare);
  const { state: offered } = useSocialProviders();
  if (accounts.state.status === "failed") {
    return (
      <ErrorPanel
        focusOnMount
        error={accounts.state.error}
        onRetry={accounts.reload}
        {...authCopy("link", accounts.state.error)}
      />
    );
  }
  if (accounts.state.status === "loading" || offered.status === "loading") {
    return (
      <LoadingStatus
        shape="rows"
        label={<Trans id="system.loading">Loading</Trans>}
        retry={accounts.reload}
        reserve="min-h-24"
      />
    );
  }
  const names = new Map((offered.status === "done" ? offered.data : []).map((one) => [one.id, one.name]));
  const { accounts: rows, can_unlink } = accounts.state.data;
  const free = [...names].filter(([id]) => !rows.some((row) => row.provider === id));
  // A creator-only installation with no provider switched on shows nothing here.
  if (rows.length === 0 && free.length === 0) return null;
  return (
    <section aria-labelledby="linked-heading" className="flex max-w-prose flex-col gap-5">
      <h2 id="linked-heading" className="font-heading text-xl">
        <Trans id="account.social.title">Sign in with a provider</Trans>
      </h2>
      <p className="text-sm">
        <Trans id="account.social.confirm">
          Linking or removing a provider asks you to confirm your password. If you signed up with a provider
          and have no password yet,{" "}
          <Link to="/forgot" className="text-link underline">
            set one with a reset email
          </Link>{" "}
          first. A provider links only when its email is the same as this account's.
        </Trans>
      </p>
      <ul
        aria-label={t({ id: "account.social.list", message: "Linked providers" })}
        className="flex flex-col gap-3"
      >
        {rows.map((row) => (
          <li key={row.id} className="flex flex-wrap items-center gap-3">
            <DirText>{names.get(row.provider) ?? row.provider}</DirText>
            <LocalizedDateTime value={new Date(row.linked_at)} timeZone={readZone()} />
            <Unlink
              account={row}
              name={names.get(row.provider) ?? row.provider}
              allowed={can_unlink}
              onDone={accounts.refresh}
            />
          </li>
        ))}
      </ul>
      <LinkOthers providers={free.map(([id, name]) => ({ id, name }))} />
    </section>
  );
}
