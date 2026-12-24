import { plural } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { type ReactNode, useRef, useState } from "react";
import { Form } from "react-aria-components";
import { useParams } from "react-router";
import { z } from "zod";
import { useLoad } from "../account/use-load";
import { SubmitButton } from "../auth/auth-frame";
import { useStepUp } from "../auth/step-up";
import { type ApiError, request } from "../http/client";
import { cleanCode, formatNumber } from "../i18n/i18n";
import { NotFoundPage } from "../pages/system-pages";
import { ConfirmChange, changeCopy, Listed, useChange, useHeadingFocus } from "../settings/member-actions";
import { type Organization, useShellData } from "../shell/shell-data";
import { Button } from "../ui/button";
import { DirText, isolate } from "../ui/dir-text";
import { ErrorPanel } from "../ui/error-panel";
import { useFormatPrefs } from "../ui/localized";
import { Select } from "../ui/select";
import { Switch } from "../ui/switch";
import { TextField } from "../ui/text-field";

const domainRow = z.object({
  id: z.string(),
  domain: z.string(),
  verified_at: z.string().nullable(),
  enforced: z.boolean(),
  people: z.number().nullable(),
  record_name: z.string().optional(),
  record_value: z.string().optional(),
});
const config = z.object({
  can_manage: z.boolean(),
  session_max_hours: z.number(),
  provider: z
    .object({
      id: z.string(),
      issuer: z.string(),
      client_id: z.string(),
      groups_claim: z.string(),
      admin_mapping_enabled: z.boolean(),
    })
    .nullable(),
  domains: z.array(domainRow),
  mappings: z.array(z.object({ idp_group: z.string(), role_key: z.string() })),
  owners: z.array(z.object({ user_id: z.string(), name: z.string(), break_glass: z.boolean() })),
});
type Config = z.infer<typeof config>;
type DomainRow = z.infer<typeof domainRow>;
const done = z.unknown();
const checked = z.object({ verified: z.boolean() });

const sendTo = (org: Organization, path: string) => `/api/v1/organizations/${org.id}/sso${path}`;
const MAPPING_ROLES = ["member", "billing", "admin"] as const;
// A TXT value or an issuer address has no space to break at.
const BREAKS = "[overflow-wrap:anywhere]";

// What a refusal of the server says in words; the address and enforcement refusals are the ones a person can act on.
function ssoCopy(error: ApiError) {
  const reason = error.details?.reason;
  if (reason === "address_not_allowed") {
    return {
      what: <Trans id="org.sso.address.what">This address is not allowed</Trans>,
      meaning: (
        <Trans id="org.sso.address.meaning">
          Use an https address on port 443. A provider on a private address needs the operator's allowlist.
        </Trans>
      ),
    };
  }
  if (reason === "no_break_glass") {
    return {
      what: <Trans id="org.sso.no_break_glass.what">A break-glass Owner is needed first</Trans>,
      meaning: (
        <Trans id="org.sso.no_break_glass.meaning">
          Name an Owner who has a password and a second factor, then turn this on. Nothing was changed.
        </Trans>
      ),
    };
  }
  if (reason === "no_provider") {
    return {
      what: <Trans id="org.sso.no_provider.what">Save the provider first</Trans>,
      meaning: (
        <Trans id="org.sso.no_provider.meaning">
          Turn this on after the provider is saved. Nothing was changed.
        </Trans>
      ),
    };
  }
  return changeCopy(error);
}

function useSsoWrite(run: () => Promise<unknown>, onDone: () => void) {
  const stepUp = useStepUp();
  return useChange(async () => {
    await stepUp(run);
    onDone();
  });
}

function Failure({ error }: { error: ApiError | null }) {
  return error ? <ErrorPanel focusOnMount error={error} {...ssoCopy(error)} /> : null;
}

function Section({ title, children }: { title: ReactNode; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-3">
      <h2 className="font-heading text-xl">{title}</h2>
      {children}
    </section>
  );
}

interface Draft {
  issuer: string;
  clientId: string;
  secret: string;
  groups: string;
  admin: boolean;
}

function ProviderFields({ draft, set }: { draft: Draft; set: (next: Partial<Draft>) => void }) {
  const { t } = useLingui();
  return (
    <>
      <TextField
        label={t({ id: "org.sso.issuer", message: "Issuer address" })}
        name="issuer"
        testId="sso-issuer"
        placeholder={t({ id: "org.sso.ph.issuer", message: "https://accounts.google.com" })}
        ltr
        isRequired
        value={draft.issuer}
        onChange={(issuer) => set({ issuer })}
      />
      <p className="text-sm text-text-muted" data-testid="sso-issuer-help">
        <Trans id="org.sso.entra_help">
          With Microsoft Entra ID, add the optional claims email and xms_edov to the app registration. Without
          them Entra sends no proof that the address was checked, and sign-in is refused.
        </Trans>
      </p>
      <TextField
        label={t({ id: "org.sso.client_id", message: "Client ID" })}
        name="client_id"
        testId="sso-client-id"
        placeholder={t({
          id: "org.sso.ph.registration",
          message: "From your identity provider's app registration",
        })}
        ltr
        isRequired
        value={draft.clientId}
        onChange={(clientId) => set({ clientId })}
      />
      <TextField
        label={t({ id: "org.sso.client_secret", message: "Client secret" })}
        name="client_secret"
        testId="sso-client-secret"
        placeholder={t({
          id: "org.sso.ph.registration",
          message: "From your identity provider's app registration",
        })}
        type="password"
        autoComplete="new-password"
        isRequired
        value={draft.secret}
        onChange={(secret) => set({ secret })}
      />
      <p className="text-sm text-text-muted">
        <Trans id="org.sso.secret_note">
          The secret is kept sealed and never shown again; enter it again to change anything here.
        </Trans>
      </p>
      <TextField
        label={t({ id: "org.sso.groups", message: "Groups claim" })}
        name="groups_claim"
        placeholder={t({ id: "org.sso.ph.groups", message: "groups" })}
        ltr
        value={draft.groups}
        onChange={(groups) => set({ groups })}
      />
      <Switch
        label={<Trans id="org.sso.admin_switch">Let a group give the Admin role</Trans>}
        isSelected={draft.admin}
        onChange={(admin) => set({ admin })}
      />
    </>
  );
}

function ProviderForm({ org, data, onSaved }: { org: Organization; data: Config; onSaved: () => void }) {
  const held = data.provider;
  const [draft, setDraft] = useState<Draft>({
    issuer: held?.issuer ?? "",
    clientId: held?.client_id ?? "",
    secret: "",
    groups: held?.groups_claim ?? "groups",
    admin: held?.admin_mapping_enabled ?? false,
  });
  const save = useSsoWrite(
    () =>
      request(done, sendTo(org, "/provider"), {
        method: "PUT",
        body: {
          issuer: draft.issuer.trim(),
          client_id: draft.clientId.trim(),
          client_secret: draft.secret,
          groups_claim: draft.groups.trim(),
          admin_mapping_enabled: draft.admin,
        },
      }),
    () => {
      setDraft((now) => ({ ...now, secret: "" }));
      onSaved();
    },
  );
  return (
    <Form
      onSubmit={(event) => {
        event.preventDefault();
        void save.run();
      }}
      className="flex flex-col gap-5"
    >
      <ProviderFields draft={draft} set={(next) => setDraft((now) => ({ ...now, ...next }))} />
      <Failure error={save.failure} />
      <SubmitButton pending={save.pending} online={save.online} testId="sso-save">
        <Trans id="org.sso.save">Save</Trans>
      </SubmitButton>
    </Form>
  );
}

function AddDomain({ org, onAdded }: { org: Organization; onAdded: () => void }) {
  const { t } = useLingui();
  const [domain, setDomain] = useState("");
  const add = useSsoWrite(
    () => request(done, sendTo(org, "/domains"), { method: "POST", body: { domain: domain.trim() } }),
    () => {
      setDomain("");
      onAdded();
    },
  );
  return (
    <Form
      onSubmit={(event) => {
        event.preventDefault();
        void add.run();
      }}
      className="flex flex-col gap-3"
    >
      <TextField
        label={t({ id: "org.sso.domain", message: "Domain" })}
        name="domain"
        testId="sso-domain"
        placeholder={t({ id: "org.sso.ph.domain", message: "example.com" })}
        ltr
        isRequired
        value={domain}
        onChange={setDomain}
      />
      <Failure error={add.failure} />
      <SubmitButton pending={add.pending} online={add.online} testId="sso-domain-add">
        <Trans id="org.sso.domain_add">Add domain</Trans>
      </SubmitButton>
    </Form>
  );
}

function CheckNow({ org, row, onChecked }: { org: Organization; row: DomainRow; onChecked: () => void }) {
  const [missed, setMissed] = useState(false);
  const check = useSsoWrite(async () => {
    const answer = await request(checked, sendTo(org, `/domains/${row.id}/check`), { method: "POST" });
    setMissed(!answer.verified);
    return answer;
  }, onChecked);
  return (
    <div className="flex flex-col items-start gap-2">
      <Button
        data-testid="sso-check"
        busy={check.pending}
        aria-disabled={check.pending || !check.online}
        onPress={() => void check.run()}
      >
        <Trans id="org.sso.check_now">Check now</Trans>
        <span className="sr-only">
          {" "}
          <DirText dir="ltr">{row.domain}</DirText>
        </span>
      </Button>
      {missed ? (
        <p role="status" data-testid="sso-check-missed">
          <Trans id="org.sso.check_missed">The record was not found yet. Nothing was changed.</Trans>
        </p>
      ) : null}
      <Failure error={check.failure} />
    </div>
  );
}

function Enforcement({ org, row, onChanged }: { org: Organization; row: DomainRow; onChanged: () => void }) {
  const [open, setOpen] = useState(false);
  const toggle = async () => {
    await request(done, sendTo(org, `/domains/${row.id}/enforcement`), {
      method: "PUT",
      body: { enforced: !row.enforced },
    });
  };
  const stepUp = useStepUp();
  return (
    <>
      <Button data-testid="sso-require" onPress={() => setOpen(true)}>
        {row.enforced ? (
          <Trans id="org.sso.stop_requiring">Stop requiring company sign-in</Trans>
        ) : (
          <Trans id="org.sso.require">Require company sign-in</Trans>
        )}
        <span className="sr-only">
          {" "}
          <DirText dir="ltr">{row.domain}</DirText>
        </span>
      </Button>
      <ConfirmChange
        title={<Trans id="org.sso.require_title">Change who can use a password</Trans>}
        label={<Trans id="org.sso.confirm">Confirm</Trans>}
        isOpen={open}
        onClose={() => setOpen(false)}
        run={() => stepUp(toggle)}
        onDone={onChanged}
        copyFor={ssoCopy}
      >
        <Impact row={row} />
      </ConfirmChange>
    </>
  );
}

function Impact({ row }: { row: DomainRow }) {
  const { t } = useLingui();
  const prefs = useFormatPrefs();
  if (row.people === null) return null;
  const shown = formatNumber(row.people, prefs);
  const where = isolate(row.domain);
  return row.enforced
    ? t({
        id: "org.sso.impact_off",
        message: plural(row.people, {
          one: `${shown} person on ${where} can use a password or a link again.`,
          other: `${shown} people on ${where} can use a password or a link again.`,
        }),
      })
    : t({
        id: "org.sso.impact_on",
        message: plural(row.people, {
          one: `${shown} person on ${where} can no longer use a password or a link.`,
          other: `${shown} people on ${where} can no longer use a password or a link.`,
        }),
      });
}

function DomainState({ row }: { row: DomainRow }) {
  return (
    <>
      <DirText dir="ltr">{row.domain}</DirText>{" "}
      {row.verified_at ? (
        <Trans id="org.sso.verified">Verified</Trans>
      ) : (
        <Trans id="org.sso.not_verified">Not verified</Trans>
      )}{" "}
      {row.enforced ? (
        <Trans id="org.sso.required">Required</Trans>
      ) : (
        <Trans id="org.sso.not_required">Not required</Trans>
      )}
      {row.people === null ? (
        <>
          {" "}
          <Trans id="org.sso.people_pending">People are not counted until the domain is verified.</Trans>
        </>
      ) : null}
    </>
  );
}

function DomainRows({
  org,
  data,
  reload,
  refresh,
}: {
  org: Organization;
  data: Config;
  reload: () => void;
  refresh: () => void;
}) {
  if (data.domains.length === 0) {
    return (
      <p>
        <Trans id="org.sso.domains_empty">
          No domain yet. Add the domain of your company email addresses.
        </Trans>
      </p>
    );
  }
  return (
    <ul className="flex flex-col gap-4">
      {data.domains.map((row) => (
        <li key={row.id} className="flex flex-col gap-2" data-testid="sso-domain-row">
          <p className={BREAKS}>
            <DomainState row={row} />
          </p>
          {row.record_name ? (
            <p className={`text-sm ${BREAKS}`}>
              <Trans id="org.sso.record">
                Publish a TXT record on <DirText dir="ltr">{row.record_name}</DirText> with the value{" "}
                <DirText dir="ltr">{row.record_value ?? ""}</DirText>
              </Trans>
            </p>
          ) : null}
          {row.verified_at ? (
            <Enforcement org={org} row={row} onChanged={reload} />
          ) : (
            <CheckNow org={org} row={row} onChecked={refresh} />
          )}
        </li>
      ))}
    </ul>
  );
}

function MappingRow({
  org,
  row,
  role,
  onDone,
}: {
  org: Organization;
  row: Config["mappings"][number];
  role: string;
  onDone: () => void;
}) {
  const remove = useSsoWrite(
    () =>
      request(done, sendTo(org, "/mappings"), {
        method: "PUT",
        body: { idp_group: row.idp_group, role_key: null },
      }),
    onDone,
  );
  return (
    <li className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-3">
        <DirText>{row.idp_group}</DirText> {role}
        <Button
          busy={remove.pending}
          aria-disabled={remove.pending || !remove.online}
          onPress={() => void remove.run()}
        >
          <Trans id="org.sso.mapping_remove">Remove</Trans>
          <span className="sr-only">
            {" "}
            <DirText>{row.idp_group}</DirText>
          </span>
        </Button>
      </div>
      <Failure error={remove.failure} />
    </li>
  );
}

type RoleOption = { value: string; label: string };

function MappingForm({ org, roles, reload }: { org: Organization; roles: RoleOption[]; reload: () => void }) {
  const { t } = useLingui();
  const [group, setGroup] = useState("");
  const [role, setRole] = useState<string>("member");
  const put = useSsoWrite(
    () =>
      request(done, sendTo(org, "/mappings"), {
        method: "PUT",
        body: { idp_group: group.trim(), role_key: role },
      }),
    () => {
      setGroup("");
      reload();
    },
  );
  return (
    <Form
      onSubmit={(event) => {
        event.preventDefault();
        void put.run();
      }}
      className="flex flex-col gap-3"
    >
      <TextField
        label={t({ id: "org.sso.group", message: "Group" })}
        name="idp_group"
        placeholder={t({ id: "org.sso.ph.group", message: "Marketing" })}
        isRequired
        value={group}
        onChange={setGroup}
      />
      <Select
        label={t({ id: "org.sso.group_role", message: "Role" })}
        value={role}
        onChange={setRole}
        options={roles}
      />
      <Failure error={put.failure} />
      <SubmitButton pending={put.pending} online={put.online}>
        <Trans id="org.sso.mapping_add">Save mapping</Trans>
      </SubmitButton>
    </Form>
  );
}

function Mappings({ org, data, reload }: { org: Organization; data: Config; reload: () => void }) {
  const { i18n } = useLingui();
  const words: Record<string, string> = {
    admin: i18n._({ id: "org.sso.role.admin", message: "Admin" }),
    member: i18n._({ id: "org.sso.role.member", message: "Member" }),
    billing: i18n._({ id: "org.sso.role.billing", message: "Billing" }),
  };
  const roles = MAPPING_ROLES.filter((key) => key !== "admin" || data.provider?.admin_mapping_enabled).map(
    (key) => ({ value: key, label: words[key] ?? key }),
  );
  return (
    <>
      {data.mappings.length === 0 ? (
        <p>
          <Trans id="org.sso.mappings_empty">No group mapping yet. Everyone who signs in is a member.</Trans>
        </p>
      ) : (
        <ul className="flex flex-col gap-2">
          {data.mappings.map((row) => (
            <MappingRow
              key={row.idp_group}
              org={org}
              row={row}
              role={words[row.role_key] ?? row.role_key}
              onDone={reload}
            />
          ))}
        </ul>
      )}
      <p className="text-sm text-text-muted">
        <Trans id="org.sso.mapping_note">
          A role set by hand is never overwritten, and a group never makes an Owner.
        </Trans>
      </p>
      <MappingForm org={org} roles={roles} reload={reload} />
    </>
  );
}

type Owner = Config["owners"][number];

// One hook per Owner, so the id and the new value are the ones on the screen when the button is pressed.
function BreakGlassRow({ org, owner, reload }: { org: Organization; owner: Owner; reload: () => void }) {
  const change = useSsoWrite(
    () =>
      request(done, sendTo(org, `/break-glass/${owner.user_id}`), {
        method: "PUT",
        body: { on: !owner.break_glass },
      }),
    reload,
  );
  return (
    <li className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-3">
        <DirText>{owner.name}</DirText>
        <Button
          busy={change.pending}
          aria-disabled={change.pending || !change.online}
          onPress={() => void change.run()}
        >
          {owner.break_glass ? (
            <Trans id="org.sso.break_glass_remove">Remove as break-glass</Trans>
          ) : (
            <Trans id="org.sso.break_glass_add">Name as break-glass</Trans>
          )}
          <span className="sr-only">
            {" "}
            <DirText>{owner.name}</DirText>
          </span>
        </Button>
      </div>
      <Failure error={change.failure} />
    </li>
  );
}

function BreakGlass({ org, data, reload }: { org: Organization; data: Config; reload: () => void }) {
  return (
    <>
      <p className="text-sm text-text-muted">
        <Trans id="org.sso.break_glass_note">
          At most two Owners can still sign in with a password when sign-in is required. Each needs a password
          and a second factor.
        </Trans>
      </p>
      <ul className="flex flex-col gap-2">
        {data.owners.map((owner) => (
          <BreakGlassRow key={owner.user_id} org={org} owner={owner} reload={reload} />
        ))}
      </ul>
    </>
  );
}

const HOURS_MIN = 1;
const HOURS_MAX = 24;
// Arabic-Indic and Persian digits count as the digits they are.
function hoursOf(text: string): number | null {
  const value = cleanCode(text);
  if (!/^[0-9]+$/.test(value)) return null;
  const hours = Number(value);
  return hours >= HOURS_MIN && hours <= HOURS_MAX ? hours : null;
}

function Lifetime({ org, data, reload }: { org: Organization; data: Config; reload: () => void }) {
  const { t } = useLingui();
  const [hours, setHours] = useState(String(data.session_max_hours));
  const [invalid, setInvalid] = useState(false);
  const field = useRef<HTMLInputElement>(null);
  const save = useSsoWrite(async () => {
    const value = hoursOf(hours);
    if (value === null) throw new Error("the lifetime was checked before it was sent");
    await request(done, sendTo(org, "/session-lifetime"), { method: "PUT", body: { hours: value } });
  }, reload);
  return (
    <Form
      onSubmit={(event) => {
        event.preventDefault();
        const bad = hoursOf(hours) === null;
        setInvalid(bad);
        if (bad) field.current?.focus();
        else void save.run();
      }}
      className="flex flex-col gap-3"
    >
      <TextField
        label={t({ id: "org.sso.hours", message: "Hours before a company session ends (1 to 24)" })}
        name="hours"
        placeholder={t({ id: "org.sso.ph.hours", message: "8" })}
        inputMode="numeric"
        inputRef={field}
        value={hours}
        onChange={(next) => {
          setHours(next);
          setInvalid(false);
        }}
        {...(invalid
          ? {
              errorMessage: t({
                id: "org.sso.hours_bad",
                message: `Enter a whole number of hours from ${HOURS_MIN} to ${HOURS_MAX}. Nothing was changed.`,
              }),
            }
          : {})}
      />
      <Failure error={save.failure} />
      <SubmitButton pending={save.pending} online={save.online}>
        <Trans id="org.sso.hours_save">Save lifetime</Trans>
      </SubmitButton>
    </Form>
  );
}

function ReadOnly({ data }: { data: Config }) {
  return (
    <>
      <p>
        <Trans id="org.sso.owners_only">Only Owners manage company sign-in.</Trans>
      </p>
      {data.provider ? (
        <p className={BREAKS}>
          <Trans id="org.sso.provider_read">
            Provider: <DirText dir="ltr">{data.provider.issuer}</DirText>
          </Trans>
        </p>
      ) : null}
      <ul className="flex flex-col gap-2">
        {data.domains.map((row) => (
          <li key={row.id} className={BREAKS} data-testid="sso-domain-row">
            <DomainState row={row} />
          </li>
        ))}
      </ul>
    </>
  );
}

function Panel({ org, data, reload }: { org: Organization; data: Config; reload: () => void }) {
  const [saved, setSaved] = useState(0);
  if (!data.can_manage) return <ReadOnly data={data} />;
  const wrote = () => {
    setSaved((n) => n + 1);
    reload();
  };
  return (
    <div className="flex flex-col gap-8">
      <p role="status" data-testid="sso-saved" className="text-sm text-text-muted">
        {saved > 0 ? <Trans id="org.sso.saved">Saved</Trans> : null}
      </p>
      <p className="text-sm text-text-muted">
        <Trans id="org.sso.no_step_up">
          People who sign in only with the company account have no second step to confirm a change at this
          time.
        </Trans>
      </p>
      <Section title={<Trans id="org.sso.provider">Provider</Trans>}>
        <ProviderForm org={org} data={data} onSaved={wrote} />
      </Section>
      <Section title={<Trans id="org.sso.domains">Domains</Trans>}>
        <DomainRows org={org} data={data} reload={wrote} refresh={reload} />
        <AddDomain org={org} onAdded={wrote} />
      </Section>
      <Section title={<Trans id="org.sso.mapping">Group mapping</Trans>}>
        <Mappings org={org} data={data} reload={wrote} />
      </Section>
      <Section title={<Trans id="org.sso.break_glass">Break-glass Owners</Trans>}>
        <BreakGlass org={org} data={data} reload={wrote} />
      </Section>
      <Section title={<Trans id="org.sso.lifetime">Session lifetime</Trans>}>
        <Lifetime org={org} data={data} reload={wrote} />
      </Section>
    </div>
  );
}

function Loaded({ org }: { org: Organization }) {
  const heading = useHeadingFocus();
  const { state, reload, refresh } = useLoad(config, sendTo(org, ""));
  return (
    <>
      <h1 ref={heading.ref} tabIndex={-1} className="font-heading text-2xl outline-none">
        <Trans id="org.sso.title">Company sign-in</Trans>
      </h1>
      <Listed state={state} reload={reload} shape="form" reserve="min-h-56">
        {(data) => <Panel org={org} data={data} reload={refresh} />}
      </Listed>
    </>
  );
}

export function OrganizationSsoPage() {
  const { org: id } = useParams();
  const data = useShellData();
  if ("error" in data) return null;
  const org = data.organizations.find((candidate) => candidate.id === id);
  if (!org || org.type === "personal") return <NotFoundPage />;
  if (org.org_role !== "owner" && org.org_role !== "admin") {
    return (
      <>
        <h1 className="font-heading text-2xl">
          <Trans id="org.sso.title">Company sign-in</Trans>
        </h1>
        <p>
          <Trans id="org.sso.need_admin">
            Only an owner or admin of this organization can see this page.
          </Trans>
        </p>
      </>
    );
  }
  return <Loaded org={org} />;
}
