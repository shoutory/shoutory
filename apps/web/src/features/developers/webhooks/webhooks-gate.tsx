import { Trans } from "@lingui/react/macro";
import type { ReactNode } from "react";
import { useParams } from "react-router";
import { NotFoundPage } from "../../../pages/system-pages";
import { useShellData } from "../../../shell/shell-data";

/** A webhook page for a member who may manage developer tools; anyone else reads why it is empty. */
export function WebhooksGate({
  title,
  children,
}: {
  title: ReactNode;
  children: (workspace: string) => ReactNode;
}) {
  const { ws } = useParams();
  const data = useShellData();
  const heading = <h1 className="font-heading text-2xl">{title}</h1>;
  if ("error" in data) return heading;
  const workspace = data.workspaces.find((candidate) => candidate.id === ws);
  if (!workspace) return <NotFoundPage />;
  if (workspace.permissions.includes("developers.manage")) return <>{children(workspace.id)}</>;
  return (
    <>
      {heading}
      <p>
        <Trans id="webhooks.need_permission">
          You need the permission to manage developer tools to see webhooks. Ask an owner or admin of this
          workspace.
        </Trans>
      </p>
    </>
  );
}
