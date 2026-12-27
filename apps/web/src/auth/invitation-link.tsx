import { Trans, useLingui } from "@lingui/react/macro";
import { useCallback } from "react";
import { type ZodType, z } from "zod";
import { useLoad } from "../account/use-load";
import { request } from "../http/client";
import { ORG_ROLES, roleLabel } from "../settings/roles";
import type { InvitationKind } from "./invitation-token";

// The token is 32 random bytes in base64url; anything else is never sent to the server.
const TOKEN_SHAPE = /^[A-Za-z0-9_-]{43}$/;
const PATH = "/api/auth/invite/peek";

const live = z.object({
  state: z.literal("live"),
  email: z.string(),
  name: z.string(),
  role: z.string(),
  role_name: z.string().optional(),
  company_domain: z.boolean().optional(),
});
export const link = z.discriminatedUnion("state", [
  live,
  z.object({ state: z.enum(["expired", "used", "revoked", "unknown"]) }),
]);

/** Where the link leads, read without changing anything. */
export function useInvitationLink(kind: InvitationKind, token: string) {
  const read = useCallback(
    async <T,>(schema: ZodType<T>, path: string): Promise<T> =>
      TOKEN_SHAPE.test(token)
        ? request(schema, path, { method: "POST", body: { kind, token } })
        : schema.parse({ state: "unknown" }),
    [kind, token],
  );
  return useLoad(link, PATH, 0, read);
}

export function InvitedTo({ kind, invitation }: { kind: InvitationKind; invitation: z.infer<typeof live> }) {
  const { i18n } = useLingui();
  const { email, name, role: key, role_name: own } = invitation;
  const organizationRole = Object.hasOwn(ORG_ROLES, key)
    ? i18n._(ORG_ROLES[key as keyof typeof ORG_ROLES])
    : key;
  const role = kind === "organization" ? organizationRole : (own ?? roleLabel(i18n, key, key));
  return (
    <div className="flex flex-col gap-2">
      <p>
        <Trans id="auth.invite.into">
          You are invited to join <bdi>{name}</bdi> as <bdi>{role}</bdi>.
        </Trans>
      </p>
      <p>
        <Trans id="auth.invite.for">
          The invitation is for <bdi>{email}</bdi>.
        </Trans>
      </p>
    </div>
  );
}
