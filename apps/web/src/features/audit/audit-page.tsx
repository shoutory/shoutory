import { Trans } from "@lingui/react/macro";
import { useParams } from "react-router";
import { NotFoundPage } from "../../pages/system-pages";
import { isUnknownWorkspace, useShellData } from "../../shell/shell-data";
import { ExportPanel } from "./audit-export";
import { FloorPanel } from "./audit-floor";
import { AuditLog } from "./audit-log";
import { RetentionPanel } from "./audit-retention";
import { VerifyPanel } from "./audit-verify";

function Workspace({ ws }: { ws: string }) {
  return (
    <div className="flex flex-col gap-8">
      <h1 className="font-heading text-2xl">
        <Trans id="audit.title">Audit log</Trans>
      </h1>
      {/* The log is last: its rows have no fixed height, so anything below it would move as they load. */}
      <VerifyPanel ws={ws} />
      <ExportPanel ws={ws} />
      <RetentionPanel ws={ws} />
      <AuditLog base={`/api/v1/workspaces/${ws}/audit-logs`} />
    </div>
  );
}

/** The workspace's audit log with its verification, export and retention. */
export function AuditPage() {
  const { ws = "" } = useParams();
  const shell = useShellData();
  if (isUnknownWorkspace(shell, ws)) return <NotFoundPage />;
  return <Workspace key={ws} ws={ws} />;
}

/** The log of every workspace of an organization, for its owners and admins; nothing here changes anything. */
export function OrganizationAuditPage() {
  const { org = "" } = useParams();
  const shell = useShellData();
  const mine = "error" in shell ? undefined : shell.organizations.find((one) => one.id === org);
  return (
    <div className="flex flex-col gap-8">
      <h1 className="font-heading text-2xl">
        <Trans id="audit.org.title">Organization audit log</Trans>
      </h1>
      <AuditLog key={org} base={`/api/v1/organizations/${org}/audit-logs`} workspaceColumn />
      {mine?.org_role === "owner" ? <FloorPanel key={org} org={org} /> : null}
    </div>
  );
}
