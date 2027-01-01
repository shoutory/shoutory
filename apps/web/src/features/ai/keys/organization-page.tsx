import { Trans } from "@lingui/react/macro";
import { useParams } from "react-router";
import { z } from "zod";
import { useLoad } from "../../../account/use-load";
import { request } from "../../../http/client";
import { NotFoundPage } from "../../../pages/system-pages";
import { type Organization, useShellData, type Workspace } from "../../../shell/shell-data";
import { Listed } from "../../../ui/change-actions";
import { PageHead } from "../../../ui/page-head";
import { KeyList } from "./key-list";
import { organizationAiPath, organizationKeysSchema, serversSchema } from "./keys-data";
import { Servers } from "./servers";

const screenSchema = z.object({ keys: organizationKeysSchema.shape.keys, ...serversSchema.shape });
type Screen = z.infer<typeof screenSchema>;

async function readTeam(_schema: z.ZodType<Screen>, path: string): Promise<Screen> {
  const [held, servers] = await Promise.all([
    request(organizationKeysSchema, `${path}/keys`),
    request(serversSchema, `${path}/servers`),
  ]);
  return { ...held, ...servers };
}

// A personal organization has servers only: its keys are not even asked for.
async function readPersonal(_schema: z.ZodType<Screen>, path: string): Promise<Screen> {
  return { keys: [], ...(await request(serversSchema, `${path}/servers`)) };
}

const Title = () => <PageHead title={<Trans id="ai.keys.title">AI keys</Trans>} />;

function Loaded({ org, workspaces }: { org: Organization; workspaces: readonly Workspace[] }) {
  const personal = org.type === "personal";
  const path = organizationAiPath(org.id);
  const { state, reload, refresh } = useLoad(screenSchema, path, 0, personal ? readPersonal : readTeam);
  return (
    <>
      <Title />
      <Listed state={state} reload={reload} shape="table" reserve="min-h-56">
        {(screen) => (
          <div className="flex flex-col gap-8">
            {personal ? null : (
              <section className="flex flex-col gap-3" data-testid="ai-keys">
                <KeyList
                  base={`${path}/keys`}
                  title={<Trans id="ai.keys.organization_keys">Organization keys</Trans>}
                  empty={
                    <Trans id="ai.keys.organization_empty">
                      No organization keys yet. Add your provider key, then choose the workspaces that use it.
                    </Trans>
                  }
                  keys={screen.keys}
                  servers={screen.servers}
                  workspaces={workspaces}
                  refresh={refresh}
                />
              </section>
            )}
            <Servers
              path={`${path}/servers`}
              servers={screen.servers}
              canAdd={screen.can_add}
              workspaces={workspaces}
              refresh={refresh}
            />
          </div>
        )}
      </Listed>
    </>
  );
}

export function OrganizationAiKeysPage() {
  const { org: id } = useParams();
  const data = useShellData();
  if ("error" in data) return <Title />;
  const org = data.organizations.find((candidate) => candidate.id === id);
  if (org?.org_role !== "owner" && org?.org_role !== "admin") {
    return (
      <>
        <Title />
        <p>
          <Trans id="ai.keys.org_denied">Only organization Owners and Admins manage organization keys.</Trans>
        </p>
      </>
    );
  }
  // A personal organization where no server can be added has nothing to show here.
  if (org.type === "personal" && !org.can_add_ai_servers) return <NotFoundPage />;
  return <Loaded org={org} workspaces={data.workspaces.filter((one) => one.organization_id === org.id)} />;
}
