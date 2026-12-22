import { Trans, useLingui } from "@lingui/react/macro";
import { type ReactNode, useState } from "react";
import { Tab, TabList, TabPanel, Tabs } from "react-aria-components";
import { readZone } from "../../../account/prefs";
import { ApiError } from "../../../http/client";
import { Button } from "../../../ui/button";
import { DirText } from "../../../ui/dir-text";
import { ErrorPanel } from "../../../ui/error-panel";
import { LocalizedDateTime } from "../../../ui/localized";
import { scopeWords } from "../consent/consent-data";
import { Snippet } from "../snippet";
import { type ClientSnippet, clientSnippets, OTHER_CLIENTS } from "./client-snippets";
import type { AppGroup } from "./connected-apps-data";

const PLUGIN = "https://github.com/shoutory/shoutory/tree/main/integrations/claude-plugin";
const LINK = "inline-flex min-h-6 pointer-coarse:min-h-11 items-center text-link underline";

// The steps of a client that is set up through its own screens; the others only take the text.
const STEPS: Record<string, ReactNode> = {
  claude: (
    <>
      <p>
        <Trans id="connect.steps.claude">
          Open Settings, then Connectors, choose Add custom connector, paste this address and sign in.
        </Trans>
      </p>
      <p className="text-sm text-text-muted">
        <Trans id="connect.steps.claude_team">
          On Claude Team or Enterprise, an owner adds the connector under Organization settings.
        </Trans>
      </p>
    </>
  ),
  chatgpt: (
    <p>
      <Trans id="connect.steps.chatgpt">
        Open chatgpt.com/plugins, press the plus, choose Add custom MCP server, paste this address and sign
        in.
      </Trans>
    </p>
  ),
};

function Client({ client }: { client: ClientSnippet }) {
  const { t } = useLingui();
  const name = client.name;
  return (
    <div className="flex flex-col gap-3">
      {STEPS[client.id]}
      {client.file === undefined ? null : (
        <p>
          <Trans id="connect.file">Add this to the file:</Trans> <DirText dir="ltr">{client.file}</DirText>
        </p>
      )}
      <Snippet
        name={t({ id: "connect.snippet", message: `Text for ${name}` })}
        code={client.code}
        testId="connect-code"
      />
      {client.signIn === undefined ? null : (
        <p>
          <Trans id="connect.then">Then run:</Trans>{" "}
          <code dir="ltr" data-testid="connect-then">
            {client.signIn}
          </code>
        </p>
      )}
    </div>
  );
}

function Grants({ apps }: { apps: readonly AppGroup[] }) {
  const { i18n } = useLingui();
  const zone = readZone();
  const may = (scopes: readonly string[]) =>
    new Intl.ListFormat(i18n.locale, { type: "unit", style: "short" }).format(
      scopes.map((code) => {
        const words = scopeWords(code);
        return typeof words === "string" ? words : i18n._(words);
      }),
    );
  return (
    <ul className="flex flex-col gap-3">
      {apps.flatMap((app) =>
        app.grants.map((grant) => (
          <li key={grant.id} className="flex flex-col text-sm">
            <span className="font-medium">
              <DirText>{app.name ?? app.client_id}</DirText> / <DirText>{grant.workspace_name}</DirText>
            </span>
            <span>
              {grant.last_used_at === null ? (
                <Trans id="connect.never_called">It has not called yet.</Trans>
              ) : (
                <>
                  <Trans id="connect.last_called">Last called</Trans>{" "}
                  <LocalizedDateTime value={new Date(grant.last_used_at)} timeZone={zone} />
                </>
              )}
            </span>
            <span>
              <Trans id="connect.may">It may:</Trans>{" "}
              {may(grant.scopes.filter((code) => !(grant.delete_not_live && code === "posts:delete")))}
            </span>
          </li>
        )),
      )}
    </ul>
  );
}

type Checked =
  | { status: "idle" | "busy" }
  | { status: "done"; apps: AppGroup[] }
  | { status: "failed"; error: ApiError };

function Check({ read }: { read: () => Promise<AppGroup[]> }) {
  const [checked, setChecked] = useState<Checked>({ status: "idle" });
  const check = async () => {
    setChecked({ status: "busy" });
    try {
      setChecked({ status: "done", apps: await read() });
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      setChecked({ status: "failed", error });
    }
  };
  return (
    <div className="flex flex-col items-start gap-3">
      <Button data-testid="connect-check" busy={checked.status === "busy"} onPress={() => void check()}>
        <Trans id="connect.check">Check connection</Trans>
      </Button>
      <div role="status" data-testid="connect-result">
        {checked.status !== "done" ? null : checked.apps.length === 0 ? (
          <p>
            <Trans id="connect.none">No app is connected yet.</Trans>
          </p>
        ) : (
          <Grants apps={checked.apps} />
        )}
      </div>
      {checked.status === "failed" ? (
        <ErrorPanel
          error={checked.error}
          what={<Trans id="connect.failed.what">We could not check the connection</Trans>}
          meaning={<Trans id="connect.failed.meaning">Nothing was changed. Try again.</Trans>}
          onRetry={() => void check()}
        />
      ) : null}
    </div>
  );
}

function Address({ url }: { url: string }) {
  const { t } = useLingui();
  return (
    <div className="flex flex-col gap-2">
      <p>
        <Trans id="connect.address.intro">Every app is given this server's address:</Trans>
      </p>
      <Snippet
        name={t({ id: "connect.address", message: "Server address" })}
        code={url}
        testId="connect-address"
      />
    </div>
  );
}

function OtherClients() {
  return (
    <div className="flex flex-col gap-1" data-testid="connect-others">
      <p>
        <Trans id="connect.others.intro">These apps also take the address as it is:</Trans>
      </p>
      <ul className="flex flex-wrap gap-x-4 text-sm">
        {OTHER_CLIENTS.map((name) => (
          <li key={name}>
            <DirText dir="ltr">{name}</DirText>
          </li>
        ))}
      </ul>
      <p className="text-sm text-text-muted">
        <Trans id="connect.others.key">
          Where an app asks for a header instead of a sign-in, as the xAI API does, give it an API key.
        </Trans>
      </p>
    </div>
  );
}

export function ConnectPanel({ read }: { read: () => Promise<AppGroup[]> }) {
  const { t } = useLingui();
  const url = `${window.location.origin}/mcp`;
  const clients = clientSnippets(url);
  return (
    <section className="flex flex-col gap-3" aria-labelledby="connect-title" data-testid="connect-panel">
      <h2 id="connect-title" className="font-heading text-xl">
        <Trans id="connect.title">Connect an AI app</Trans>
      </h2>
      <Address url={url} />
      <Tabs className="flex flex-col gap-3">
        <TabList
          aria-label={t({ id: "connect.clients", message: "Choose your app" })}
          className="flex flex-wrap gap-2"
        >
          {clients.map((client) => (
            <Tab
              key={client.id}
              id={client.id}
              className="min-h-6 pointer-coarse:min-h-11 cursor-pointer rounded-md border border-border-control px-3 py-1 outline-offset-2 data-[focus-visible]:outline-2 data-[focus-visible]:outline-focus data-[selected]:bg-highlight data-[selected]:font-medium"
            >
              {client.name}
            </Tab>
          ))}
        </TabList>
        {clients.map((client) => (
          <TabPanel key={client.id} id={client.id}>
            <Client client={client} />
          </TabPanel>
        ))}
      </Tabs>
      <OtherClients />
      <a href={PLUGIN} className={LINK}>
        <Trans id="connect.plugin">A plugin for Claude Code</Trans>
      </a>
      <Check read={read} />
    </section>
  );
}
