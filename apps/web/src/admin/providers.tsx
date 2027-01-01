import { Trans, useLingui } from "@lingui/react/macro";
import { z } from "zod";
import { useLoad } from "../account/use-load";
import { Listed } from "../ui/change-actions";
import { type Column, DataTable } from "../ui/data-table";
import { DirText } from "../ui/dir-text";
import { EmptyState } from "../ui/empty-state";
import { PageHead } from "../ui/page-head";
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
  const columns: Column<Provider>[] = [
    {
      id: "name",
      header: t({ id: "admin.providers.col_name", message: "Provider" }),
      rowHeader: true,
      cell: (provider) => <DirText>{provider.display_name}</DirText>,
    },
    {
      id: "stage",
      header: t({ id: "admin.providers.col_stage", message: "Stage" }),
      cell: (provider) =>
        provider.lifecycle === "beta" ? (
          <Trans id="admin.providers.beta">Beta</Trans>
        ) : (
          <Trans id="admin.providers.ga">Available</Trans>
        ),
    },
    {
      id: "redirect",
      header: t({ id: "admin.providers.col_redirect", message: "Redirect URI to register" }),
      cell: (provider) => (
        <div className="min-w-40 max-w-80 break-words">
          <RedirectUri provider={provider} />
        </div>
      ),
    },
    {
      id: "api",
      header: t({ id: "admin.providers.col_api", message: "API version" }),
      cell: (provider) =>
        provider.api_version === null ? "-" : <DirText dir="ltr">{provider.api_version}</DirText>,
    },
    {
      id: "ends",
      header: t({ id: "admin.providers.col_ends", message: "Ends on" }),
      className: "whitespace-nowrap",
      cell: (provider) => <Ends date={provider.api_ends_on} now={now} />,
    },
  ];
  return (
    <DataTable
      label={t({ id: "admin.providers.table", message: "Providers" })}
      testId="providers-scroll"
      captionNames
      rows={providers}
      rowId={(provider) => provider.id}
      columns={columns}
    />
  );
}

function Ends({ date, now }: { date: string | null; now: Date }) {
  if (date === null) return <Trans id="admin.providers.no_end">No end date announced</Trans>;
  return (
    <>
      <DirText dir="ltr">{date}</DirText> (UTC)
      <span className="block text-sm">
        <VersionEnds endsOn={date} now={now} />
      </span>
    </>
  );
}

export function ProvidersPage() {
  const { state, reload } = useLoad(listSchema, "/api/v1/admin/providers");
  return (
    <>
      <PageHead title={<Trans id="admin.providers.title">Provider apps</Trans>} />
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
