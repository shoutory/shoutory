import { useLingui } from "@lingui/react/macro";
import { useParams } from "react-router";
import { AttentionDot } from "./attention";
import type { MoreLink } from "./more-menu";
import {
  type ShellData,
  useAiWriting,
  useCan,
  useCanEditPosts,
  useCanOpenShareLinks,
  useShellData,
  useShellWorkspace,
} from "./shell-data";

/** The groups of the menu, in the order it shows them; `other` has no heading. */
export const GROUPS = [
  "today",
  "publishing",
  "library",
  "clients",
  "workspace",
  "organization",
  "other",
] as const;
export type Group = (typeof GROUPS)[number];

export interface RailLink extends MoreLink {
  readonly group: Group;
  /** Kept in the bottom bar below 768 px; every other link is in More there. */
  readonly bar?: true;
  readonly end?: true;
}

const own = (
  group: Group,
  to: string,
  key: string,
  label: string,
  flags: Partial<RailLink> = {},
): RailLink => ({ group, key, to, label, ...flags });

function usePostLinks(ws: string, canCompose: boolean): RailLink[] {
  const { t } = useLingui();
  const here = (path: string) => `/w/${ws}${path}`;
  return [
    own("today", here(""), "home", t({ id: "shell.nav.home", message: "Home" }), { bar: true, end: true }),
    own("today", here("/calendar"), "calendar", t({ id: "shell.nav.calendar", message: "Calendar" }), {
      bar: true,
    }),
    own("today", here("/board"), "board", t({ id: "shell.nav.board", message: "Board" })),
    own("publishing", here("/posts"), "posts", t({ id: "posts.title", message: "Posts" }), {
      bar: true,
      end: true,
    }),
    ...(canCompose
      ? [
          own("publishing", here("/posts/new"), "new-post", t({ id: "posts.new", message: "New post" }), {
            bar: true,
            end: true,
          }),
        ]
      : []),
    own("publishing", here("/queues"), "queues", t({ id: "shell.nav.queues", message: "Queues" })),
    own(
      "publishing",
      here("/recurring"),
      "recurring",
      t({ id: "shell.nav.recurring", message: "Recurring posts" }),
    ),
    own(
      "publishing",
      here("/evergreen"),
      "evergreen",
      t({ id: "shell.nav.evergreen", message: "Evergreen" }),
    ),
    own("publishing", here("/rss"), "rss", t({ id: "shell.nav.rss", message: "Feeds" })),
    own("publishing", here("/import"), "import", t({ id: "shell.nav.import", message: "Import" })),
    own(
      "publishing",
      here("/campaigns"),
      "campaigns",
      t({ id: "shell.nav.campaigns", message: "Campaigns" }),
    ),
    own("publishing", here("/labels"), "labels", t({ id: "shell.nav.labels", message: "Labels" })),
    own(
      "publishing",
      here("/utm-presets"),
      "utm-presets",
      t({ id: "shell.nav.utm_presets", message: "UTM presets" }),
    ),
  ];
}

function useLibraryAndWorkspaceLinks(ws: string, canAudit: boolean): RailLink[] {
  const { t } = useLingui();
  const here = (path: string) => `/w/${ws}${path}`;
  return [
    own("library", here("/media"), "media", t({ id: "shell.nav.media", message: "Media" })),
    own("library", here("/ideas"), "ideas", t({ id: "shell.nav.ideas", message: "Ideas" })),
    own("workspace", here("/channels"), "channels", t({ id: "shell.nav.channels", message: "Channels" })),
    own(
      "workspace",
      here("/notifications"),
      "notifications",
      t({ id: "shell.nav.notifications", message: "Notifications" }),
    ),
    ...(canAudit
      ? [own("workspace", here("/settings/audit"), "audit", t({ id: "audit.title", message: "Audit log" }))]
      : []),
  ];
}

// Approval is for workspaces of a shared organization: whoever can read posts sees the inbox, whoever manages settings
// the policy and the roles, and whoever manages the portal or the client links the share links.
function useApprovalLinks(
  ws: string,
  can: { canView: boolean; canManage: boolean; canShare: boolean },
): RailLink[] {
  const { t } = useLingui();
  const settings = (path: string) => `/w/${ws}/settings/${path}`;
  return [
    ...(can.canView
      ? [
          own(
            "clients",
            `/w/${ws}/approvals`,
            "approvals",
            t({ id: "approval.inbox.title", message: "Approvals" }),
          ),
        ]
      : []),
    ...(can.canShare
      ? [
          own(
            "clients",
            settings("share-links"),
            "share-links",
            t({ id: "share_links.title", message: "Share links" }),
          ),
        ]
      : []),
    ...(can.canManage
      ? [
          own(
            "workspace",
            settings("approval-policy"),
            "approval-policy",
            t({ id: "approval.title", message: "Approval policy" }),
          ),
          own("workspace", settings("roles"), "roles", t({ id: "roles.title", message: "Roles" })),
        ]
      : []),
  ];
}

// The last links of a workspace: export for whoever holds the export code, deleting the workspace for its Owner, and
// Settings for everyone.
function useWorkspaceTailLinks(ws: string | undefined): RailLink[] {
  const { t } = useLingui();
  const canExport = useCan(ws ?? "", "data.export");
  const canDelete = useCan(ws ?? "", "workspace.danger");
  const canDevelop = useCan(ws ?? "", "developers.manage");
  // The agents page also holds the AI keys, which settings.manage opens, and, while the writing features are on, the
  // words to avoid, which every reader of the workspace sees.
  const canManageAi = useCan(ws ?? "", "settings.manage");
  const canRead = useCan(ws ?? "", "posts.view");
  const writes = useAiWriting(ws ?? "");
  if (!ws) return [];
  const here = (path: string, key: string, label: string) =>
    own("workspace", `/w/${ws}/settings/${path}`, key, label);
  return [
    ...(canDevelop
      ? [
          here("developers", "developers", t({ id: "start.title", message: "Developers" })),
          here("api-keys", "api-keys", t({ id: "api_keys.title", message: "API keys" })),
          here("oauth-apps", "oauth-apps", t({ id: "oauth_apps.title", message: "OAuth apps" })),
          here("webhooks", "webhooks", t({ id: "webhooks.title", message: "Webhooks" })),
        ]
      : []),
    ...(canDevelop || canManageAi || (canRead && writes)
      ? [here("agents", "agents", t({ id: "agents.policy.title", message: "Agents and AI" }))]
      : []),
    ...(canDevelop
      ? [here("request-log", "request-log", t({ id: "request_log.title", message: "Request log" }))]
      : []),
    ...(canExport ? [here("data", "data", t({ id: "data_export.title", message: "Data export" }))] : []),
    ...(canDelete ? [here("danger", "danger", t({ id: "danger.title", message: "Delete workspace" }))] : []),
    here("general", "settings", t({ id: "shell.nav.settings", message: "Settings" })),
  ];
}

// The organization links of a shared organization. All clients is for a person who reaches several of its clients or
// owns or administers it: the server answers not-found to anyone else. Clients, Billing and the audit log are for a
// person with a seat in the organization (its owners and admins read the audit log); one who only holds a seat in a
// workspace sees All clients alone.
function useOrganizationLinks(
  lists: Extract<ShellData, { organizations: unknown }> | undefined,
  orgId: string | undefined,
): RailLink[] {
  const { t } = useLingui();
  const org = lists?.organizations.find((candidate) => candidate.id === orgId);
  const type = org?.type ?? lists?.workspaces.find((w) => w.organization_id === orgId)?.organization_type;
  if (!lists || type === undefined || type === "personal") return [];
  const admin = org?.org_role === "owner" || org?.org_role === "admin";
  const reaches = lists.workspaces.filter((w) => w.organization_id === orgId && !w.archived_at).length;
  const here = (path: string, key: string, label: string) =>
    own("organization", `/o/${orgId}/${path}`, key, label);
  return [
    ...(admin || reaches > 1
      ? [
          own(
            "clients",
            `/o/${orgId}`,
            "all-clients",
            t({ id: "all_clients.title", message: "All clients" }),
            {
              end: true,
            },
          ),
        ]
      : []),
    ...(org
      ? [
          own(
            "clients",
            `/o/${orgId}/clients`,
            "clients",
            t({ id: "shell.nav.clients", message: "Clients" }),
          ),
          here("billing", "billing", t({ id: "shell.nav.billing", message: "Billing" })),
        ]
      : []),
    ...(admin
      ? [
          here("members", "org-members", t({ id: "shell.nav.org_members", message: "Organization members" })),
          here("audit", "org-audit", t({ id: "audit.org.title", message: "Organization audit log" })),
          here("ai-keys", "ai-keys", t({ id: "ai.keys.title", message: "AI keys" })),
        ]
      : []),
    ...(org?.org_role === "owner"
      ? [here("data", "org-data", t({ id: "org_data.title", message: "Organization data" }))]
      : []),
  ];
}

// The links that hang on the kind of organization: its members and model servers, and the shortener of a workspace.
function useOwnerLinks(
  lists: Extract<ShellData, { organizations: unknown }> | undefined,
  { ws, orgId, shared }: { ws: string | undefined; orgId: string | undefined; shared: boolean },
): RailLink[] {
  const { t } = useLingui();
  const canManage = useCan(ws ?? "", "settings.manage");
  const ownServers = lists?.organizations.some(
    (one) => one.id === orgId && one.type === "personal" && one.can_add_ai_servers,
  );
  const inWorkspace = (path: string, key: string, label: string) =>
    own("workspace", `/w/${ws}/settings/${path}`, key, label);
  return [
    // A personal organization has none of the organization links; its owner still adds model servers.
    ...(ownServers
      ? [own("workspace", `/o/${orgId}/ai-keys`, "ai-keys", t({ id: "ai.keys.title", message: "AI keys" }))]
      : []),
    ...(shared
      ? [inWorkspace("members", "members", t({ id: "shell.nav.members", message: "Members" }))]
      : []),
    ...(ws && canManage
      ? [
          inWorkspace(
            "link-shortener",
            "link-shortener",
            t({ id: "shell.nav.link_shortener", message: "Link shortener" }),
          ),
        ]
      : []),
  ];
}

/**
 * Every link the person is offered. New post only to a role that may edit posts, the organization links to a shared
 * organization, Members to a workspace of one, and Admin to an instance admin.
 */
export function useMenuLinks(): RailLink[] {
  const { org } = useParams();
  const ws = useShellWorkspace();
  const { t } = useLingui();
  const data = useShellData();
  // Every hook is asked on every page; outside a workspace what it answers is not shown.
  const id = ws ?? "";
  const canCompose = useCanEditPosts(id);
  const canManage = useCan(id, "settings.manage");
  const canView = useCan(id, "posts.view");
  const canShare = useCanOpenShareLinks(id);
  const canAudit = useCan(id, "audit.read");
  const tail = useWorkspaceTailLinks(ws);
  const lists = "error" in data ? undefined : data;
  const current = lists?.workspaces.find((workspace) => workspace.id === ws);
  const orgId = org ?? current?.organization_id;
  const postLinks = usePostLinks(id, canCompose);
  const restLinks = useLibraryAndWorkspaceLinks(id, canAudit);
  const organizationLinks = useOrganizationLinks(lists, orgId);
  const approvalLinks = useApprovalLinks(id, { canView, canManage, canShare });
  const shared = current !== undefined && current.organization_type !== "personal";
  const ownerLinks = useOwnerLinks(lists, { ws, orgId, shared });
  return [
    ...(ws ? [...postLinks, ...restLinks] : []),
    ...organizationLinks,
    ...ownerLinks,
    ...(ws && shared ? approvalLinks : []),
    ...tail,
    ...(lists?.admin === true
      ? [
          own("other", "/admin", "admin", t({ id: "shell.nav.admin", message: "Admin" }), {
            mark: <AttentionDot />,
          }),
        ]
      : []),
  ];
}
