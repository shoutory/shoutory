import { Trans } from "@lingui/react/macro";
import { Link, useInRouterContext, useLocation, useParams, useRouteLoaderData } from "react-router";
import type { ApiError } from "../http/client";
import { reasonCatalog, refusalEntry } from "../i18n/reason-words";
import { SHELL_ROUTE_ID, type ShellData } from "../shell/shell-data";

// What a page asks of its reader; a page not listed is open to every member.
const NEEDS: readonly (readonly [RegExp, string])[] = [
  [/^settings\/(?:api-keys|oauth-apps|webhooks|agents)/, "developers.manage"],
  [/^settings\/data$/, "data.export"],
  [/^settings\/danger$/, "workspace.danger"],
  [/^settings\/audit$/, "audit.read"],
  [/^settings\/(?:approval-policy|roles)$/, "settings.manage"],
  [/^settings\/share-links$/, "share.manage portal.manage"],
  [/^settings\/branding$/, "branding.manage"],
  [/^posts\/new$/, "posts.edit"],
  [/^approvals$/, "posts.view"],
];

function opens(fix: string, data: ShellData | undefined, ws: string | undefined, org: string | undefined) {
  if (!data || "error" in data) return false;
  if (fix.startsWith("account/")) return true;
  if (fix.startsWith("admin/")) return data.admin === true;
  if (fix.startsWith("o/")) {
    const role = data.organizations.find((one) => one.id === org)?.org_role;
    return role === "owner" || (role === "admin" && fix !== "o/{org}/data");
  }
  const needed = NEEDS.find(([page]) => page.test(fix))?.[1].split(" ");
  const held = data.workspaces.find((one) => one.id === ws)?.permissions;
  return needed === undefined || needed.some((code) => held?.includes(code));
}

type Catalog = NonNullable<ReturnType<typeof reasonCatalog>>;
type Fix = Parameters<Catalog["pagePath"]>[0];

const OF_A_FILE: ReadonlySet<string> = new Set(["media_unavailable", "media_preparing"]);

function PageLink({ catalog, fix, refusedFile }: { catalog: Catalog; fix: Fix; refusedFile: boolean }) {
  const { ws, postId, channelId, org, id } = useParams();
  const { pathname } = useLocation();
  const data = useRouteLoaderData<ShellData>(SHELL_ROUTE_ID);
  if (!opens(fix, data, ws, org)) return null;
  const path = catalog.pagePath(fix, { workspace: ws, post: postId, channel: channelId, org, item: id });
  if (path === null || path === pathname) return null;
  // A file a post refuses is taken off in its composer, so the post's own page mends nothing from there.
  if (refusedFile && pathname === `${path}/edit`) return null;
  return (
    <Link to={path} className="min-h-6 pointer-coarse:min-h-11 self-start text-sm link-alone">
      <Trans id="system.error.open_page">Open the page</Trans>
    </Link>
  );
}

/** The page that fixes a refusal, where the route holds its ids and the person may open it. */
export function FixLink({ error }: { error: ApiError }) {
  const routed = useInRouterContext();
  const catalog = reasonCatalog();
  const key = refusalEntry(error);
  const fix = key && catalog?.REASONS[key].fix;
  return routed && catalog && fix ? (
    <PageLink catalog={catalog} fix={fix} refusedFile={OF_A_FILE.has(key)} />
  ) : null;
}
