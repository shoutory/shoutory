import type { ReactNode } from "react";
import { useParams } from "react-router";
import { NotFoundPage } from "../../pages/system-pages";
import { useShellData } from "../../shell/shell-data";
import { PageHead } from "../../ui/page-head";

/** A developer page for a member who may manage developer tools; anyone else reads why it is empty. */
export function DeveloperGate({
  title,
  refused,
  children,
}: {
  title: ReactNode;
  refused: ReactNode;
  children: (workspace: string) => ReactNode;
}) {
  const { ws } = useParams();
  const data = useShellData();
  const heading = <PageHead title={title} />;
  if ("error" in data) return heading;
  const workspace = data.workspaces.find((candidate) => candidate.id === ws);
  if (!workspace) return <NotFoundPage />;
  if (workspace.permissions.includes("developers.manage")) return <>{children(workspace.id)}</>;
  return (
    <>
      {heading}
      <p>{refused}</p>
    </>
  );
}
