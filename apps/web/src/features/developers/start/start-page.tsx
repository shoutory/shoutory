import { Trans, useLingui } from "@lingui/react/macro";
import type { ReactNode } from "react";
import { Link } from "react-router";
import { DirText } from "../../../ui/dir-text";
import { PageHead } from "../../../ui/page-head";
import { DeveloperGate } from "../developer-gate";
import { Snippet } from "../snippet";

const SOURCE = "https://github.com/shoutory/shoutory/tree/main";
const LINK = "inline-flex min-h-6 pointer-coarse:min-h-11 items-center link-alone";

// The reader puts their own key here. It is kept apart so the line never reads as a command carrying a real one.
const KEY_PLACEHOLDER = "shy_YOUR_KEY";
const firstRequest = (workspace: string) =>
  `curl -H "Authorization: Bearer ${KEY_PLACEHOLDER}" \\\n  ${window.location.origin}/api/v1/workspaces/${workspace}/posts`;

// The server answers the documents itself, so they are plain links; the rest is read in the public repository.
const RESOURCES: readonly { href: string; words: ReactNode }[] = [
  {
    href: "/docs/developers/openapi.json",
    words: <Trans id="start.openapi">The API description (OpenAPI)</Trans>,
  },
  { href: "/docs/developers/mcp.md", words: <Trans id="start.mcp">Connect an AI app (MCP)</Trans> },
  { href: "/docs/developers/cli.md", words: <Trans id="start.cli">The command line</Trans> },
  { href: "/docs/developers/webhooks.md", words: <Trans id="start.webhooks">Webhooks</Trans> },
  { href: "/llms.txt", words: <Trans id="start.llms">The same list for AI tools (llms.txt)</Trans> },
  { href: `${SOURCE}/packages/cli/skills/shoutory`, words: <Trans id="start.skill">The agent skill</Trans> },
  {
    href: `${SOURCE}/integrations/claude-plugin`,
    words: <Trans id="start.plugin">The Claude Code plugin</Trans>,
  },
  {
    href: `${SOURCE}/packages/provider-sdk`,
    words: <Trans id="start.provider">Write a provider for another network</Trans>,
  },
  { href: `${SOURCE}/packages/sdk-node`, words: <Trans id="start.sdk.node">The Node library</Trans> },
  { href: `${SOURCE}/packages/sdk-python`, words: <Trans id="start.sdk.python">The Python library</Trans> },
  {
    href: `${SOURCE}/integrations`,
    words: <Trans id="start.integrations">n8n, Zapier, Make and GitHub Actions</Trans>,
  },
];

function FirstRequest({ workspace }: { workspace: string }) {
  const { t } = useLingui();
  return (
    <section className="flex flex-col gap-3" aria-labelledby="start-first">
      <h2 id="start-first" className="font-heading text-xl">
        <Trans id="start.first.title">Your first request</Trans>
      </h2>
      <p className="max-w-prose">
        <Trans id="start.first.body">
          Make a key on the API keys page and put it in place of the placeholder.
        </Trans>{" "}
        <Link to={`/w/${workspace}/settings/api-keys`} className={LINK}>
          <Trans id="api_keys.title">API keys</Trans>
        </Link>
      </p>
      <p>
        <Trans id="start.first.workspace">The id of this workspace:</Trans>{" "}
        <code data-testid="start-workspace" className="break-all">
          <DirText dir="ltr">{workspace}</DirText>
        </code>
      </p>
      <Snippet
        name={t({ id: "start.first.snippet", message: "First request" })}
        code={firstRequest(workspace)}
        testId="start-request"
      />
    </section>
  );
}

function Versions() {
  return (
    <section
      className="flex flex-col items-start gap-2"
      aria-labelledby="start-versions"
      data-testid="start-deprecation"
    >
      <h2 id="start-versions" className="font-heading text-xl">
        <Trans id="start.versions.title">Versions and removals</Trans>
      </h2>
      <p>
        <Trans id="system.about.version">Version</Trans>{" "}
        <span data-testid="start-version">
          <DirText dir="ltr">{import.meta.env.SHOUTORY_VERSION}</DirText>
        </span>
      </p>
      <p>
        <Trans id="start.versions.none">No deprecations announced</Trans>
      </p>
      <a href="/docs/developers/deprecation.md" className={LINK}>
        <Trans id="start.versions.policy">How something is removed</Trans>
      </a>
    </section>
  );
}

export function DeveloperStartPage() {
  const title = <Trans id="start.title">Developers</Trans>;
  return (
    <DeveloperGate
      title={title}
      refused={
        <Trans id="start.need_permission">
          You need the permission to manage developer tools to see this page. Ask an owner or admin of this
          workspace.
        </Trans>
      }
    >
      {(workspace) => (
        <div className="flex flex-col gap-8">
          <PageHead title={title} />
          <FirstRequest workspace={workspace} />
          <section className="flex flex-col gap-2" aria-labelledby="start-read">
            <h2 id="start-read" className="font-heading text-xl">
              <Trans id="start.read.title">What to read</Trans>
            </h2>
            <ul data-testid="start-links" className="flex flex-col items-start">
              {RESOURCES.map((resource) => (
                <li key={resource.href}>
                  <a href={resource.href} className={LINK}>
                    {resource.words}
                  </a>
                </li>
              ))}
            </ul>
          </section>
          <Versions />
        </div>
      )}
    </DeveloperGate>
  );
}
