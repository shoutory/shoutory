import { useLingui } from "@lingui/react/macro";
import { useParams } from "react-router";
import type { Page } from "./menu";
import { useShellData, useShellWorkspace } from "./shell-data";

/**
 * The pages of the organization one is in, which the switcher holds. A person with a seat in it sees its clients and
 * billing, its owners and admins the rest, and its data is the owner's. A personal organization has none of them but
 * the model servers its owner may add.
 */
export function useOrganizationPages(): Page[] {
  const { t } = useLingui();
  const { org } = useParams();
  const ws = useShellWorkspace();
  const data = useShellData();
  if ("error" in data) return [];
  const orgId = org ?? data.workspaces.find((workspace) => workspace.id === ws)?.organization_id;
  const mine = data.organizations.find((candidate) => candidate.id === orgId);
  if (mine === undefined) return [];
  const personal = mine.type === "personal";
  const owner = !personal && mine.org_role === "owner";
  const admin = !personal && (mine.org_role === "owner" || mine.org_role === "admin");
  const at = (path: string, key: string, label: string, allowed: boolean): Page[] =>
    allowed ? [{ to: `/o/${mine.id}/${path}`, key, label }] : [];
  return [
    ...at("clients", "clients", t({ id: "shell.nav.clients", message: "Clients" }), !personal),
    ...at(
      "members",
      "org-members",
      t({ id: "shell.nav.org_members", message: "Organization members" }),
      admin,
    ),
    ...at("audit", "org-audit", t({ id: "audit.org.title", message: "Organization audit log" }), admin),
    ...at(
      "ai-keys",
      "ai-keys",
      t({ id: "ai.keys.title", message: "AI keys" }),
      admin || (personal && mine.can_add_ai_servers),
    ),
    ...at("sso", "org-sso", t({ id: "org.sso.title", message: "Company sign-in" }), admin),
    ...at("branding", "org-branding", t({ id: "org.branding.title", message: "Branding" }), admin),
    ...at("billing", "billing", t({ id: "shell.nav.billing", message: "Billing" }), !personal),
    ...at("data", "org-data", t({ id: "org_data.title", message: "Organization data" }), owner),
  ];
}
