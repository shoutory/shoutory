import { Trans, useLingui } from "@lingui/react/macro";
import { HEX_COLOR } from "@shoutory/core/branding/contrast";
import { useState } from "react";
import { Form } from "react-aria-components";
import { useParams } from "react-router";
import { z } from "zod";
import { useLoad } from "../account/use-load";
import { SubmitButton } from "../auth/auth-frame";
import { useMediaFacts } from "../features/composer/media-state";
import { request } from "../http/client";
import { NotFoundPage } from "../pages/system-pages";
import { useCan, useSharesWithClients } from "../shell/shell-data";
import { Button } from "../ui/button";
import { changeCopy, Listed, useChange } from "../ui/change-actions";
import { DirText } from "../ui/dir-text";
import { ErrorPanel } from "../ui/error-panel";
import { PageHead } from "../ui/page-head";
import {
  brandColours,
  type ColourDraft,
  ColourFields,
  ContrastFailure,
  colourDraftOf,
  coloursOf,
  contrastPairs,
  LiveNotes,
  NO_COLOURS,
  useColourLabels,
} from "./brand-colours";
import { LogoField, LogoPicture, useLogo, useLogoLimits } from "./brand-logo";

export const brand = z.object({ colours: brandColours, logo_media_id: z.string().nullable() });
type Brand = z.infer<typeof brand>;
const done = z.unknown();
const path = (workspace: string) => `/api/v1/workspaces/${workspace}/branding`;

function SetLogo({ workspace, id }: { workspace: string; id: string }) {
  const { facts } = useMediaFacts(workspace, [id]);
  return <LogoPicture ws={workspace} row={facts.get(id)} />;
}

function ReadOnly({ workspace, data }: { workspace: string; data: Brand }) {
  const labels = useColourLabels();
  const values = colourDraftOf(data.colours);
  return (
    <>
      <p className="text-text-muted">
        <Trans id="settings.brand.read_only">Your role cannot change the colours or the logo.</Trans>
      </p>
      {data.logo_media_id === null ? (
        <p>
          <Trans id="settings.brand.logo_none">This workspace has no logo of its own.</Trans>
        </p>
      ) : (
        <SetLogo workspace={workspace} id={data.logo_media_id} />
      )}
      {data.colours === null ? (
        <p>
          <Trans id="settings.brand.none">No colours are set. Clients see the default look.</Trans>
        </p>
      ) : (
        <dl className="grid gap-3 sm:grid-cols-2">
          {labels.map(({ field, label }) => (
            <div key={field}>
              <dt className="text-sm font-medium">{label}</dt>
              <dd>
                <DirText dir="ltr">{values[field]}</DirText>
              </dd>
            </div>
          ))}
        </dl>
      )}
    </>
  );
}

function useBrandForm(workspace: string, data: Brand) {
  const [draft, setDraft] = useState(() => colourDraftOf(data.colours));
  const [stored, setStored] = useState(draft);
  const [saved, setSaved] = useState(false);
  const [tried, setTried] = useState(false);
  const parsed = coloursOf(draft);
  const colours = parsed.ok ? parsed.colours : null;
  const logo = useLogo(workspace, data.logo_media_id);
  // The logo of the last save sent, which a refusal is about.
  const [sentLogo, setSentLogo] = useState<string | null>(null);
  const save = useChange(async () => {
    const body = { colours, logo_media_id: logo.id };
    setSentLogo(body.logo_media_id);
    await request(done, path(workspace), { method: "PUT", body });
    setStored(draft);
    logo.markSaved(body.logo_media_id);
    setSaved(true);
  });
  const submit = () => {
    setTried(true);
    // A file still in work would be refused as if it were the wrong kind.
    if (parsed.ok && !logo.waiting && !save.pending && save.online) void save.run();
  };
  const changed =
    logo.changed ||
    Object.entries(draft).some(([field, value]) => stored[field as keyof typeof stored] !== value);
  const incomplete = tried && !parsed.ok;
  return { draft, setDraft, colours, logo, sentLogo, save, submit, changed, saved, incomplete };
}

function Incomplete({ draft }: { draft: ColourDraft }) {
  const { i18n } = useLingui();
  const wrong = useColourLabels().filter(({ field }) => !HEX_COLOR.test(draft[field]));
  const names = new Intl.ListFormat(i18n.locale).format(wrong.map(({ label }) => label));
  return (
    <p role="alert" className="text-danger">
      <Trans id="settings.brand.incomplete">Fill in all four colours, or none of them. Check: {names}.</Trans>
    </p>
  );
}

type Save = ReturnType<typeof useChange>;

// The server names a logo it cannot use, and the words for it go once another file is chosen.
function SaveFailure({
  failure,
  logo,
  sent,
}: {
  failure: NonNullable<Save["failure"]>;
  logo: string | null;
  sent: string | null;
}) {
  const { size, side } = useLogoLimits();
  if (contrastPairs(failure).length > 0) return <ContrastFailure error={failure} />;
  if (failure.details?.reason === "logo_unsuitable" && sent !== null)
    return logo === sent ? (
      <p data-testid="brand-logo-refused" role="alert" className="text-danger">
        <Trans id="settings.brand.logo_refused">
          Use a PNG or JPEG of at most {size} KB and {side} pixels on each side.
        </Trans>
      </p>
    ) : null;
  return <ErrorPanel focusOnMount error={failure} {...changeCopy(failure)} />;
}

function Editor({ workspace, data }: { workspace: string; data: Brand }) {
  const form = useBrandForm(workspace, data);
  const { save } = form;
  return (
    <Form
      className="flex flex-col gap-5"
      onSubmit={(event) => {
        event.preventDefault();
        form.submit();
      }}
    >
      <ColourFields value={form.draft} onChange={form.setDraft} />
      <LiveNotes draft={form.draft} colours={form.colours} />
      <LogoField ws={workspace} logo={form.logo} />
      {form.incomplete ? <Incomplete draft={form.draft} /> : null}
      <p role="status" data-testid="brand-state" className="min-h-6 text-sm text-text-muted">
        {form.changed ? (
          <Trans id="settings.general.unsaved">Unsaved changes</Trans>
        ) : form.saved ? (
          <Trans id="account.profile.saved">Saved</Trans>
        ) : null}
      </p>
      {save.failure ? <SaveFailure failure={save.failure} logo={form.logo.id} sent={form.sentLogo} /> : null}
      <div className="flex flex-wrap gap-3">
        <SubmitButton testId="brand-save" pending={save.pending} online={save.online}>
          <Trans id="account.profile.save">Save</Trans>
        </SubmitButton>
        <Button data-testid="brand-reset" onPress={() => form.setDraft(NO_COLOURS)}>
          <Trans id="settings.brand.reset">Remove the colours</Trans>
        </Button>
      </div>
    </Form>
  );
}

/** A personal workspace has no clients, so it has no page for what they see. */
export function BrandPage() {
  const { ws = "" } = useParams();
  return useSharesWithClients(ws) ? <BrandScreen ws={ws} /> : <NotFoundPage />;
}

function BrandScreen({ ws }: { ws: string }) {
  const allowed = useCan(ws, "branding.manage");
  const load = useLoad(brand, path(ws));
  return (
    <div className="flex max-w-prose flex-col gap-5">
      <PageHead title={<Trans id="settings.brand.title">Client branding</Trans>} />
      <p>
        <Trans id="settings.brand.intro">
          The colours and logo your clients see in the portal and in mail sent to them. The name they see is
          the workspace's.
        </Trans>
      </p>
      <Listed state={load.state} reload={load.reload} shape="form">
        {(data) =>
          allowed ? <Editor key={ws} workspace={ws} data={data} /> : <ReadOnly workspace={ws} data={data} />
        }
      </Listed>
    </div>
  );
}
