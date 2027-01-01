import { Trans, useLingui } from "@lingui/react/macro";
import { NavLink, Outlet, useRevalidator } from "react-router";
import { shellCopy } from "../auth/auth-copy";
import { ApiError } from "../http/client";
import { NotFoundPage } from "../pages/system-pages";
import { AttentionDot, useAttention } from "../shell/attention";
import { useShellData } from "../shell/shell-data";
import { ErrorPanel } from "../ui/error-panel";
import { TitleSlot } from "../ui/page-head";

const NAV_LINK = "min-h-6 pointer-coarse:min-h-11 link-alone";

function MonitoringLink() {
  const { state } = useAttention();
  return (
    <NavLink to="/admin/monitoring" className={NAV_LINK}>
      <Trans id="admin.monitoring.title">Monitoring</Trans>
      {state === "unread" ? (
        <span className="text-text-muted">
          {" "}
          <Trans id="admin.monitoring.state_unread">(state could not be read)</Trans>
        </span>
      ) : null}
      <AttentionDot />
    </NavLink>
  );
}

// A non-admin sees the not-found page, as the server answers 404 to the same calls. A failed read is neither yes nor
// no, so it shows the error panel.
export function AdminShell() {
  const data = useShellData();
  const { t } = useLingui();
  const revalidator = useRevalidator();
  const failure = "error" in data ? data.error : data.admin instanceof ApiError ? data.admin : undefined;
  if (failure)
    return (
      <ErrorPanel
        error={failure}
        onRetry={() => void revalidator.revalidate()}
        {...shellCopy("link", failure)}
      />
    );
  if ("error" in data || data.admin !== true) return <NotFoundPage />;
  return (
    <TitleSlot>
      <nav
        aria-label={t({ id: "admin.nav_label", message: "Admin sections" })}
        className="flex flex-wrap gap-5"
      >
        <NavLink to="/admin/flags" className={NAV_LINK}>
          <Trans id="admin.nav.flags">Feature flags</Trans>
        </NavLink>
        <NavLink to="/admin/signup" className={NAV_LINK}>
          <Trans id="admin.nav.signup">Sign-up</Trans>
        </NavLink>
        <NavLink to="/admin/users" className={NAV_LINK}>
          <Trans id="admin.nav.users">Users</Trans>
        </NavLink>
        <NavLink to="/admin/workspaces" className={NAV_LINK}>
          <Trans id="admin.nav.workspaces">Workspaces</Trans>
        </NavLink>
        <MonitoringLink />
        <NavLink to="/admin/numbers" className={NAV_LINK}>
          <Trans id="admin.numbers.title">Platform numbers</Trans>
        </NavLink>
        <NavLink to="/admin/system" className={NAV_LINK}>
          <Trans id="admin.nav.system">Mail and storage</Trans>
        </NavLink>
        <NavLink to="/admin/releases" className={NAV_LINK}>
          <Trans id="admin.nav.releases">Releases</Trans>
        </NavLink>
        <NavLink to="/admin/providers" className={NAV_LINK}>
          <Trans id="admin.nav.providers">Provider apps</Trans>
        </NavLink>
      </nav>
      <Outlet />
    </TitleSlot>
  );
}
