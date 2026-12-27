import { brandFailures, HEX_COLOR } from "@shoutory/core/branding/contrast";
import { z } from "zod";
import type { AuthService } from "../../auth/auth.js";
import { callDefiner } from "../../errors/definer-refusal.js";
import { Refusal } from "../../errors/refusal.js";
import { type App, defineRoute, type InUserTx } from "../../http/define-route.js";
import { checkSender, type SenderCheck, senderChallenge } from "../../mail/branding-sender.js";
import type { MailSettings } from "../admin/mail.js";

const uuid = z.uuid().transform((id) => id.toLowerCase());
const organizationParams = z.strictObject({ organization_id: uuid });
const workspaceParams = z.strictObject({ workspace_id: uuid });

// The same rules as the table's checks: a name travels in a mail header and on a client page, so no control character,
// quote, line or paragraph separator, zero-width mark or bidirectional control.
const NAME_CHARS = /^[^\p{Cc}"\u{200b}-\u{200f}\u{2028}-\u{202e}\u{2066}-\u{2069}\u{feff}]*$/u;
const ADDRESS = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;

const hex = z.string().regex(HEX_COLOR);
const pair = z.strictObject({ primary: hex, on_primary: hex });
const colours = z.strictObject({ light: pair, dark: pair });
type Colours = z.infer<typeof colours>;
const name = (max: number) => z.string().trim().min(1).max(max).regex(NAME_CHARS);

const organizationBody = z.strictObject({
  product_name: name(60).nullable(),
  colours: colours.nullable(),
  logo: z.strictObject({ workspace_id: uuid, media_id: uuid }).nullable(),
  sender: z.strictObject({ address: z.string().max(254).regex(ADDRESS), name: name(78) }).nullable(),
});
const workspaceBody = z.strictObject({ colours: colours.nullable(), logo_media_id: uuid.nullable() });

// A colour set that is below its minimum is refused with each failing pair and its ratio, so the screen can name them.
function requireReadable(set: Colours | null): void {
  if (set === null) return;
  const failures = brandFailures({
    light: { primary: set.light.primary, onPrimary: set.light.on_primary },
    dark: { primary: set.dark.primary, onPrimary: set.dark.on_primary },
  });
  if (failures.length === 0) return;
  throw new Refusal("unprocessable_content", "the colours are not readable enough", {
    details: {
      reason: "contrast",
      pairs: failures.map((failure) => `${failure.theme}:${failure.pair}`),
      ratios: failures.map((failure) => failure.ratio.toFixed(2)),
    },
  });
}

// The four columns of a colour set, in the order the writers take them: light primary and on-primary, then dark.
const columnsOf = (set: Colours | null): (string | null)[] =>
  set === null
    ? [null, null, null, null]
    : [set.light.primary, set.light.on_primary, set.dark.primary, set.dark.on_primary];

interface ColourRow {
  primary_light: string | null;
  on_primary_light: string | null;
  primary_dark: string | null;
  on_primary_dark: string | null;
}
const coloursOf = (row: ColourRow | undefined): Colours | null =>
  row?.primary_light && row.on_primary_light && row.primary_dark && row.on_primary_dark
    ? {
        light: { primary: row.primary_light, on_primary: row.on_primary_light },
        dark: { primary: row.primary_dark, on_primary: row.on_primary_dark },
      }
    : null;

interface OrganizationRow extends ColourRow {
  product_name: string | null;
  logo_workspace_id: string | null;
  logo_media_id: string | null;
  sender_address: string | null;
  sender_name: string | null;
  sender_verified_at: Date | null;
}

const ORGANIZATION_ROW = `SELECT product_name, primary_light, on_primary_light, primary_dark, on_primary_dark,
    logo_workspace_id, logo_media_id, sender_address, sender_name, sender_verified_at
  FROM app.organization_branding WHERE organization_id = $1`;

interface Deps {
  readonly auth: AuthService;
  readonly mail: MailSettings;
}

// Looks the three records up (outside any transaction) and records the answer for that address. A failed lookup is
// "unknown" and leaves the sender as it is.
async function verifySender(
  { auth, mail }: Deps,
  input: { organizationId: string; address: string; requestId: string; clientAddress: string },
  inUserTx: InUserTx,
): Promise<SenderCheck> {
  const resolveTxt = auth.sso.resolveTxt;
  if (resolveTxt === undefined) throw new Refusal("service_unavailable", "senders cannot be checked here");
  const result = await checkSender({
    organizationId: input.organizationId,
    address: input.address,
    pepper: auth.mail.pepper,
    previousPeppers: auth.mail.previousPeppers,
    resolveTxt,
    dkimSelector: mail.dkimSelector,
  });
  if (result.status !== "unknown") {
    await inUserTx((tx) =>
      tx.query("SELECT app.organization_sender_mark($1, $2, $3, $4, $5)", [
        input.organizationId,
        input.address,
        result.status === "verified",
        input.requestId,
        auth.ipHmac(input.clientAddress),
      ]),
    );
  }
  return result;
}

const ORGANIZATION_PATH = "/api/v1/organizations/{organization_id}/branding";

function registerOrganizationRead({ auth }: Deps, app: App): void {
  const path = ORGANIZATION_PATH;
  defineRoute(app, {
    method: "get",
    path,
    policy: "session",
    access: { organization: "organization_id" },
    params: organizationParams,
    handler: async ({ tx, scope }) => {
      const found = await tx.query<OrganizationRow>(ORGANIZATION_ROW, [scope.organizationId]);
      const row = found.rows[0];
      return {
        product_name: row?.product_name ?? null,
        colours: coloursOf(row),
        logo: row?.logo_media_id
          ? { workspace_id: row.logo_workspace_id, media_id: row.logo_media_id }
          : null,
        sender: row?.sender_address
          ? {
              address: row.sender_address,
              name: row.sender_name,
              verified_at: row.sender_verified_at,
              challenge: senderChallenge(auth.mail.pepper, scope.organizationId, row.sender_address),
            }
          : null,
      };
    },
  });
}

function registerOrganizationSave(deps: Deps, app: App): void {
  const { auth } = deps;
  const path = ORGANIZATION_PATH;
  defineRoute(app, {
    method: "put",
    path,
    policy: "session",
    access: "user",
    params: organizationParams,
    body: organizationBody,
    handler: async ({ c, params, body, clientAddress, inUserTx }) => {
      const requestId = c.get("requestId");
      // The colours are judged only after the save has authorized the caller; a refusal rolls the save back.
      await inUserTx(async (tx) => {
        await tx.query(
          "SELECT app.organization_branding_save($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)",
          [
            params.organization_id,
            body.product_name,
            ...columnsOf(body.colours),
            body.logo?.workspace_id ?? null,
            body.logo?.media_id ?? null,
            body.sender?.address ?? null,
            body.sender?.name ?? null,
            requestId,
            auth.ipHmac(clientAddress),
          ],
        );
        requireReadable(body.colours);
      });
      // The sender is checked as it is saved, within the same window as the check button.
      if (!body.sender) return { saved: true };
      const canCheck =
        auth.sso.resolveTxt !== undefined &&
        (await auth.throttle.tryTake("branding_check", params.organization_id));
      if (!canCheck) return { saved: true, sender: "unknown" };
      const input = {
        organizationId: params.organization_id,
        address: body.sender.address,
        requestId,
        clientAddress,
      };
      return { saved: true, sender: (await verifySender(deps, input, inUserTx)).status };
    },
  });
}

function registerSenderCheck(deps: Deps, app: App): void {
  const { auth } = deps;
  defineRoute(app, {
    method: "post",
    path: `${ORGANIZATION_PATH}/sender/check`,
    policy: "session",
    access: "user",
    params: organizationParams,
    handler: async ({ c, params, clientAddress, inUserTx }) => {
      const opened = await inUserTx((tx) =>
        tx.query<{ address: string }>("SELECT app.organization_sender_open($1) AS address", [
          params.organization_id,
        ]),
      );
      const address = opened.rows[0]?.address;
      if (address === undefined) throw new Refusal("not_found", "no sender");
      await auth.throttle.spend("branding_check", params.organization_id);
      const input = {
        organizationId: params.organization_id,
        address,
        requestId: c.get("requestId"),
        clientAddress,
      };
      const { status, records, challenge } = await verifySender(deps, input, inUserTx);
      return { status, records, challenge };
    },
  });
}

const WORKSPACE_ROW = `SELECT primary_light, on_primary_light, primary_dark, on_primary_dark, logo_media_id
  FROM app.workspace_branding WHERE workspace_id = $1`;

function registerWorkspace(app: App, auth: Pick<AuthService, "ipHmac">): void {
  const path = "/api/v1/workspaces/{workspace_id}/branding";
  defineRoute(app, {
    method: "get",
    path,
    policy: "session",
    access: { workspace: "workspace_id" },
    params: workspaceParams,
    handler: async ({ tx, scope }) => {
      const found = await tx.query<ColourRow & { logo_media_id: string | null }>(WORKSPACE_ROW, [
        scope.workspaceId,
      ]);
      const row = found.rows[0];
      return { colours: coloursOf(row), logo_media_id: row?.logo_media_id ?? null };
    },
  });
  defineRoute(app, {
    method: "put",
    path,
    policy: "session",
    access: { workspace: "workspace_id", permission: "branding.manage" },
    params: workspaceParams,
    body: workspaceBody,
    handler: async ({ c, tx, scope, body, clientAddress }) => {
      requireReadable(body.colours);
      await callDefiner(tx, "SELECT app.workspace_branding_save($1, $2, $3, $4, $5, $6, $7, $8)", [
        scope.workspaceId,
        ...columnsOf(body.colours),
        body.logo_media_id,
        c.get("requestId"),
        auth.ipHmac(clientAddress),
      ]);
      return { saved: true };
    },
  });
}

export function registerBranding(app: App, auth: AuthService, mail: MailSettings): void {
  const deps = { auth, mail };
  registerOrganizationRead(deps, app);
  registerOrganizationSave(deps, app);
  registerSenderCheck(deps, app);
  registerWorkspace(app, auth);
}
