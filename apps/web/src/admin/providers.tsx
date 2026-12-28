import { Trans, useLingui } from "@lingui/react/macro";
import { z } from "zod";
import { useLoad } from "../account/use-load";
import { Listed } from "../ui/change-actions";
import { DirText } from "../ui/dir-text";
import { EmptyState } from "../ui/empty-state";
import { SocialCredentials } from "./social-credentials";
import { VersionEnds } from "./version-ends";

const providerSchema = z.object({
  id: z.string(),
  display_name: z.string(),
  lifecycle: z.enum(["beta", "ga"]),
  auth_kind: z.string(),
  needs_instance_host: z.boolean(),
  registration: z.enum(["redirect_uri", "per_server", "client_document", "none"]),
  redirect_uri: z.string().nullable(),
  api_version: z.string().nullable(),
  api_ends_on: z.string().nullable(),
});
const listSchema = z.array(providerSchema);
type Provider = z.infer<typeof providerSchema>;

function RedirectUri({ provider }: { provider: Provider }) {
  switch (provider.registration) {
    case "per_server":
      return (
        <Trans id="admin.providers.per_server">
          Nothing to register: Shoutory registers itself on each server as a person connects.
        </Trans>
      );
    case "client_document":
      return (
        <Trans id="admin.providers.client_document">
          Nothing to register: Shoutory publishes its own client document at this instance's public address.
        </Trans>
      );
    case "none":
      return (
        <Trans id="admin.providers.none">
          Nothing to register: each workspace connects with its own bot token or webhook address.
        </Trans>
      );
    case "redirect_uri":
      return <DirText dir="ltr">{provider.redirect_uri}</DirText>;
  }
}

function ProviderTable({ providers }: { providers: Provider[] }) {
  const { t } = useLingui();
  const now = new Date();
  return (
    // The scrolling wrapper is a named region that takes focus, so a keyboard can scroll a table wider than the screen.
    // biome-ignore lint/a11y/useSemanticElements: a region with a tab stop, not a section the rule expects
    <div
      role="region"
      aria-label={t({ id: "admin.providers.table", message: "Providers" })}
      className="relative overflow-x-auto"
      data-testid="providers-scroll"
      // biome-ignore lint/a11y/noNoninteractiveTabindex: a scroll container must be focusable to scroll by keyboard
      tabIndex={0}
    >
      <table className="w-full text-start">
        <thead>
          <tr>
            <th className="pe-5 text-start">
              <Trans id="admin.providers.col_name">Provider</Trans>
            </th>
            <th className="pe-5 text-start">
              <Trans id="admin.providers.col_stage">Stage</Trans>
            </th>
            <th className="pe-5 text-start">
              <Trans id="admin.providers.col_redirect">Redirect URI to register</Trans>
            </th>
            <th className="pe-5 text-start">
              <Trans id="admin.providers.col_api">API version</Trans>
            </th>
            <th className="text-start">
              <Trans id="admin.providers.col_ends">Ends on</Trans>
            </th>
          </tr>
        </thead>
        <tbody>
          {providers.map((provider) => (
            <tr key={provider.id}>
              <td className="py-2 pe-5">
                <DirText>{provider.display_name}</DirText>
              </td>
              <td className="py-2 pe-5">
                {provider.lifecycle === "beta" ? (
                  <Trans id="admin.providers.beta">Beta</Trans>
                ) : (
                  <Trans id="admin.providers.ga">Available</Trans>
                )}
              </td>
              <td className="py-2 pe-5">
                <div className="min-w-40 max-w-80 break-words">
                  <RedirectUri provider={provider} />
                </div>
              </td>
              <td className="py-2 pe-5">
                {provider.api_version === null ? "-" : <DirText dir="ltr">{provider.api_version}</DirText>}
              </td>
              <td className="py-2 whitespace-nowrap">
                {provider.api_ends_on === null ? (
                  <Trans id="admin.providers.no_end">No end date announced</Trans>
                ) : (
                  <>
                    <DirText dir="ltr">{provider.api_ends_on}</DirText> (UTC)
                    <span className="block text-sm">
                      <VersionEnds endsOn={provider.api_ends_on} now={now} />
                    </span>
                  </>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function ProvidersPage() {
  const { state, reload } = useLoad(listSchema, "/api/v1/admin/providers");
  return (
    <>
      <h1 className="font-heading text-2xl">
        <Trans id="admin.providers.title">Provider apps</Trans>
      </h1>
      <p className="max-w-prose text-sm">
        <Trans id="admin.providers.intro">
          Register each provider's app with the redirect URI below. Only the sign-in credentials can be saved
          here.
        </Trans>
      </p>
      <SocialCredentials />
      <Listed state={state} reload={reload} shape="table">
        {(providers) =>
          providers.length === 0 ? (
            <EmptyState
              kind="first-use"
              title={<Trans id="admin.providers.empty_title">There are no providers in this build</Trans>}
            >
              <Trans id="admin.providers.empty_body">
                Each channel provider that needs an app of your own appears here once it ships.
              </Trans>
            </EmptyState>
          ) : (
            <ProviderTable providers={providers} />
          )
        }
      </Listed>
    </>
  );
}
