import { useLingui } from "@lingui/react/macro";
import { useParams } from "react-router";
import type { IconName } from "../ui/icon";
import {
  useAiWriting,
  useCan,
  useCanEditPosts,
  useCanOpenShareLinks,
  useShellData,
  useShellWorkspace,
} from "./shell-data";

/** The groups of the menu, in the order it shows them. */
export const GROUPS = ["today", "publishing", "library", "clients", "workspace"] as const;
export type Group = (typeof GROUPS)[number];

export interface Page {
  /** A stable name of the link, for its test id. */
  readonly key: string;
  readonly to: string;
  readonly label: string;
}

export interface MenuItem extends Page {
  readonly group: Group;
  readonly icon: IconName;
  /** Kept in the bottom bar below 768 px; every other item is in More there. */
  readonly bar?: true;
  /** The pages inside the item; from two on they show as tabs on each of them. The item opens the first. */
  readonly tabs: readonly Page[];
  /** Pages reached from a button on one of the tabs, which keep the item marked. */
  readonly under: readonly string[];
  /** Only its own addresses mark it, never one that merely begins like it. */
  readonly end?: true;
}

const page = (to: string, key: string, label: string, allowed = true): Page[] =>
  allowed ? [{ to, key, label }] : [];

// An item the person may open no page of is not offered.
function item(
  group: Group,
  [key, icon]: readonly [string, IconName],
  label: string,
  tabs: readonly Page[],
  flags: Partial<Pick<MenuItem, "bar" | "end" | "under">> = {},
): MenuItem[] {
  const first = tabs[0];
  return first ? [{ group, key, icon, label, to: first.to, tabs, under: [], ...flags }] : [];
}

function useDailyItems(ws: string): MenuItem[] {
  const { t } = useLingui();
  const canCompose = useCanEditPosts(ws);
  const at = (path: string) => `/w/${ws}${path}`;
  const home = t({ id: "shell.nav.home", message: "Home" });
  const calendar = t({ id: "shell.nav.calendar", message: "Calendar" });
  const write = t({ id: "posts.new", message: "New post" });
  const posts = t({ id: "posts.title", message: "Posts" });
  return [
    ...item("today", ["home", "home"], home, page(at(""), "home", home), { bar: true, end: true }),
    ...item("today", ["calendar", "calendar"], calendar, page(at("/calendar"), "calendar", calendar), {
      bar: true,
    }),
    ...item(
      "publishing",
      ["new-post", "write"],
      write,
      page(at("/posts/new"), "new-post", write, canCompose),
      {
        bar: true,
        end: true,
      },
    ),
    ...item(
      "publishing",
      ["posts", "posts"],
      posts,
      [
        ...page(at("/posts"), "posts", posts),
        ...page(at("/board"), "board", t({ id: "shell.nav.board", message: "Board" })),
      ],
      { bar: true, under: [at("/import"), at("/restore-hold")] },
    ),
  ];
}

function usePublishingItems(ws: string): MenuItem[] {
  const { t } = useLingui();
  const at = (path: string) => `/w/${ws}${path}`;
  const queues = t({ id: "shell.nav.queues", message: "Queues" });
  const campaigns = t({ id: "shell.nav.campaigns", message: "Campaigns" });
  const media = t({ id: "shell.nav.media", message: "Media" });
  const ideas = t({ id: "shell.nav.ideas", message: "Ideas" });
  return [
    ...item("publishing", ["queues", "queues"], queues, [
      ...page(at("/queues"), "queues", queues),
      ...page(at("/recurring"), "recurring", t({ id: "shell.nav.recurring", message: "Recurring posts" })),
      ...page(at("/evergreen"), "evergreen", t({ id: "shell.nav.evergreen", message: "Evergreen" })),
      ...page(at("/rss"), "rss", t({ id: "shell.nav.rss", message: "Feeds" })),
    ]),
    ...item("publishing", ["campaigns", "campaigns"], campaigns, [
      ...page(at("/campaigns"), "campaigns", campaigns),
      ...page(at("/labels"), "labels", t({ id: "shell.nav.labels", message: "Labels" })),
      ...page(at("/utm-presets"), "utm-presets", t({ id: "shell.nav.utm_presets", message: "UTM presets" })),
    ]),
    ...item("library", ["media", "media"], media, page(at("/media"), "media", media)),
    ...item("library", ["ideas", "ideas"], ideas, page(at("/ideas"), "ideas", ideas)),
  ];
}

// All clients is for a person who reaches several clients of the organization or owns or administers it: the server
// answers not-found to anyone else. Its own four tabs are drawn by its pages.
function useClientItems(ws: string): MenuItem[] {
  const { t } = useLingui();
  const { org } = useParams();
  const data = useShellData();
  const canView = useCan(ws, "posts.view");
  const canManage = useCan(ws, "settings.manage");
  const canShare = useCanOpenShareLinks(ws);
  if ("error" in data) return [];
  const current = data.workspaces.find((workspace) => workspace.id === ws);
  const orgId = org ?? current?.organization_id;
  const mine = data.organizations.find((candidate) => candidate.id === orgId);
  const type = mine?.type ?? data.workspaces.find((w) => w.organization_id === orgId)?.organization_type;
  if (orgId === undefined || type === undefined || type === "personal") return [];
  const admin = mine?.org_role === "owner" || mine?.org_role === "admin";
  const reaches = data.workspaces.filter((w) => w.organization_id === orgId && !w.archived_at).length;
  const everyone = `/o/${orgId}`;
  const all = t({ id: "all_clients.title", message: "All clients" });
  const inbox = `/w/${ws}/approvals`;
  const policy = `/w/${ws}/settings/approval-policy`;
  const approvals = t({ id: "approval.inbox.title", message: "Approvals" });
  const links = t({ id: "share_links.title", message: "Share links" });
  return [
    ...item(
      "clients",
      ["all-clients", "clients"],
      all,
      page(everyone, "all-clients", all, admin || reaches > 1),
      {
        end: true,
        under: ["calendar", "approvals", "channels"].map((view) => `${everyone}/${view}`),
      },
    ),
    ...(current === undefined || current.organization_type === "personal"
      ? []
      : [
          ...item(
            "clients",
            ["approvals", "approvals"],
            approvals,
            // The policy is a button in the inbox; who may not read posts but manages settings goes to it directly.
            canView ? page(inbox, "approvals", approvals) : page(policy, "approvals", approvals, canManage),
            { under: [policy] },
          ),
          ...item(
            "clients",
            ["share-links", "share"],
            links,
            page(`/w/${ws}/settings/share-links`, "share-links", links, canShare),
          ),
        ]),
  ];
}

function useSettingsPages(ws: string, shared: boolean): Page[] {
  const { t } = useLingui();
  const canManage = useCan(ws, "settings.manage");
  const canDevelop = useCan(ws, "developers.manage");
  const canAudit = useCan(ws, "audit.read");
  const canExport = useCan(ws, "data.export");
  const canDelete = useCan(ws, "workspace.danger");
  // The agents page also holds the AI keys, which settings.manage opens, and, while the writing features are on, the
  // words to avoid, which every reader of the workspace sees.
  const canRead = useCan(ws, "posts.view");
  const writes = useAiWriting(ws);
  const at = (path: string, key: string, label: string, allowed = true) =>
    page(`/w/${ws}/settings/${path}`, key, label, allowed);
  return [
    ...at("general", "general", t({ id: "shell.nav.general", message: "General" })),
    ...at("branding", "branding", t({ id: "settings.brand.title", message: "Client branding" }), shared),
    ...at(
      "link-shortener",
      "link-shortener",
      t({ id: "shell.nav.link_shortener", message: "Link shortener" }),
      canManage,
    ),
    ...at("developers", "developers", t({ id: "start.title", message: "Developers" }), canDevelop),
    ...at("api-keys", "api-keys", t({ id: "api_keys.title", message: "API keys" }), canDevelop),
    ...at("oauth-apps", "oauth-apps", t({ id: "oauth_apps.title", message: "OAuth apps" }), canDevelop),
    ...at("webhooks", "webhooks", t({ id: "webhooks.title", message: "Webhooks" }), canDevelop),
    ...at(
      "agents",
      "agents",
      t({ id: "agents.policy.title", message: "Agents and AI" }),
      canDevelop || canManage || (canRead && writes),
    ),
    ...at("request-log", "request-log", t({ id: "request_log.title", message: "Request log" }), canDevelop),
    ...at("audit", "audit", t({ id: "audit.title", message: "Audit log" }), canAudit),
    ...at("data", "data", t({ id: "data_export.title", message: "Data export" }), canExport),
    ...at("danger", "danger", t({ id: "danger.title", message: "Delete workspace" }), canDelete),
  ];
}

// Members are for workspaces of a shared organization, and their roles for whoever manages settings there.
function useWorkspaceItems(ws: string): MenuItem[] {
  const { t } = useLingui();
  const data = useShellData();
  const canManage = useCan(ws, "settings.manage");
  const shared =
    !("error" in data) &&
    data.workspaces.some((one) => one.id === ws && one.organization_type !== "personal");
  const settings = useSettingsPages(ws, shared);
  const channels = t({ id: "shell.nav.channels", message: "Channels" });
  const members = t({ id: "shell.nav.members", message: "Members" });
  return [
    ...item("workspace", ["channels", "channels"], channels, page(`/w/${ws}/channels`, "channels", channels)),
    ...item("workspace", ["members", "members"], members, [
      ...page(`/w/${ws}/settings/members`, "members", members, shared),
      ...page(
        `/w/${ws}/settings/roles`,
        "roles",
        t({ id: "roles.title", message: "Roles" }),
        shared && canManage,
      ),
    ]),
    ...item(
      "workspace",
      ["settings", "settings"],
      t({ id: "shell.nav.settings", message: "Settings" }),
      settings,
    ),
  ];
}

/** Every item of the menu the person is offered, each page of the app in one of them. */
export function useMenu(): MenuItem[] {
  // Every hook is asked on every page; outside a workspace what it answers is not shown.
  const ws = useShellWorkspace();
  const id = ws ?? "";
  const daily = useDailyItems(id);
  const publishing = usePublishingItems(id);
  const clients = useClientItems(id);
  const workspace = useWorkspaceItems(id);
  if (ws === undefined) return clients;
  return [...daily, ...publishing, ...clients, ...workspace];
}

const pathsOf = (one: MenuItem) => [...one.tabs.map((tab) => tab.to), ...one.under];

/** The item the address belongs to: one that names it, else one whose page it lies under. */
export function itemAt(items: readonly MenuItem[], pathname: string): MenuItem | undefined {
  return (
    items.find((one) => pathsOf(one).includes(pathname)) ??
    items.find((one) => !one.end && pathsOf(one).some((path) => pathname.startsWith(`${path}/`)))
  );
}
