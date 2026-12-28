import { createHash, randomBytes, randomUUID } from "node:crypto";
import { SealedSecret } from "@shoutory/core/crypto";
import { keyDigest } from "../../src/auth/api-key.js";
import type { Place } from "./restore-acts.js";
import { ask, createKey, givePassword, mailedToken, PASSWORD, signIn } from "./restore-api.js";
import { ORIGIN, type Running } from "./restore-world.js";

// Every way in that waits to be used. `make` creates one the way the instance does and gives back its use: "works" or
// "refused". One made before the backup must be refused after `restore`, beside one made afterwards that works.
export interface Link {
  readonly name: string;
  readonly make: (at: Place, api: Running) => Promise<(at_: Running) => Promise<"works" | "refused">>;
}

const answered = (status: number) => (status < 400 ? "works" : "refused");

async function cleared(at: Place): Promise<void> {
  await at.world.rows("DELETE FROM app.rate_buckets");
}

async function cookieOf(at: Place, api: Running, email: string): Promise<string> {
  await cleared(at);
  const signed = await signIn(api, email);
  if (signed.status !== 200) throw new Error(`${email} cannot sign in: ${signed.status}`);
  return signed.cookie;
}

// An account that belongs to nothing, with a password.
async function outsider(at: Place) {
  const userId = randomUUID();
  await at.world.rows('INSERT INTO auth."user" (id, name, email, email_verified) VALUES ($1, $2, $3, true)', [
    userId,
    "outsider",
    `${userId}@example.test`,
  ]);
  return givePassword(at.world, userId);
}

const invitation: Link = {
  name: "a pending invitation",
  make: async (at, api) => {
    const invitee = await outsider(at);
    const made = await ask(api, `/api/v1/organizations/${at.organization}/invitations`, {
      cookie: await cookieOf(at, api, at.owner.email),
      body: { email: invitee.email, org_role: "member" },
    });
    if (made.status >= 400) throw new Error(`no invitation: ${JSON.stringify(made.body)}`);
    const token = await mailedToken(at.world, invitee.email);
    return async (later) => {
      const cookie = await cookieOf(at, later, invitee.email);
      const accepted = await ask(later, "/api/v1/organization-invitations/accept", {
        cookie,
        body: { token },
      });
      return answered(accepted.status);
    };
  },
};

// The smallest picture there is.
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhWpKaQAAAABJRU5ErkJggg==",
  "base64",
);

// An upload link is made by the agent tool; the row writes what that tool writes and sends through the link's route.
const uploadLink: Link = {
  name: "an upload link",
  make: async (at, api) => {
    const session = await cookieOf(at, api, at.owner.email);
    // The tool that makes the link asks for `drafts:create`.
    const scopes = ["posts:read", "posts:schedule", "drafts:create"];
    const key = await createKey(at.world, api, session, at.workspace, scopes);
    const token = randomBytes(32).toString("base64url");
    const digest = keyDigest(new SealedSecret("ledger-test-pepper-0123456789abcdef"), `upload-link:${token}`);
    await at.world.rows(
      `WITH asset AS (
         INSERT INTO app.media_assets (workspace_id, object_key, file_name, mime, byte_size, state, source, created_by)
         VALUES ($1, $2, 'one.png', 'image/png', $3, 'pending_upload', 'upload', $4) RETURNING id),
       upload AS (
         INSERT INTO app.media_uploads (workspace_id, media_id, expires_at, declared_size)
         SELECT $1, id, now() + interval '1 hour', $3 FROM asset)
       INSERT INTO app.media_upload_links (workspace_id, media_id, token_hmac, caller_kind, caller_id, expires_at)
       SELECT $1, id, $5, 'api_key', $4, now() + interval '1 hour' FROM asset`,
      [at.workspace, `ws/${at.workspace}/${randomUUID()}`, PNG.length, key.id, digest],
    );
    return async (later) => {
      const sent = await fetch(`${later.url()}/api/v1/uploads/${token}`, {
        method: "PUT",
        headers: { "content-type": "image/png" },
        body: PNG,
      });
      return answered(sent.status);
    };
  },
};

// The fixture network connects by a key, so no connect link can be made for it here; the row is written and opened.
const connectLink: Link = {
  name: "a connect link",
  make: async (at) => {
    const token = randomBytes(32).toString("base64url");
    const digest = createHash("sha256").update(Buffer.from(token, "base64url")).digest();
    await at.world.rows(
      `WITH made AS (
         INSERT INTO app.share_links (workspace_id, kind, token_hash, created_by)
         VALUES ($1, 'connect', $2, $3) RETURNING id)
       INSERT INTO app.share_link_connect (workspace_id, link_id, provider_id)
       SELECT $1, id, 'fixture' FROM made`,
      [at.workspace, digest, at.owner.userId],
    );
    return async (later) => {
      await cleared(at);
      const page = await ask(later, "/api/share/page");
      const nonce = (page.body.data as { nonce?: string } | undefined)?.nonce;
      const opened = await ask(later, "/api/share/open", {
        cookie: page.cookie,
        body: { token, nonce, remember: false, kind: "connect" },
      });
      return (opened.body.data as { state?: string } | undefined)?.state === "opened" ? "works" : "refused";
    };
  },
};

const deviceCode: Link = {
  name: "a device code",
  make: async (at, api) => {
    await cleared(at);
    const fields = {
      client_id: "shoutory-cli",
      scope: "offline_access posts:read",
      resource: `${ORIGIN}/api/v1`,
    };
    const made = await fetch(`${api.url()}/api/auth/device/code`, {
      method: "POST",
      body: new URLSearchParams(fields),
    });
    const { user_code } = (await made.json()) as { user_code: string };
    return async (later) => {
      const cookie = await cookieOf(at, later, at.owner.email);
      await ask(later, "/api/auth/device/lookup", { cookie, body: { user_code } });
      const approved = await ask(later, "/api/auth/device/approve", {
        cookie,
        body: { user_code, workspace_ids: [at.workspace] },
      });
      return answered(approved.status);
    };
  },
};

const resetMail: Link = {
  name: "a password reset mail",
  make: async (at, api) => {
    const person = await outsider(at);
    await cleared(at);
    await ask(api, "/api/auth/request-password-reset", { body: { email: person.email } });
    const token = await mailedToken(at.world, person.email);
    return async (later) => {
      await cleared(at);
      const body = { token, newPassword: `${PASSWORD}-reset` };
      return answered((await ask(later, "/api/auth/reset-password", { body })).status);
    };
  },
};

const signInLink: Link = {
  name: "a sign-in link",
  make: async (at, api) => {
    const person = await outsider(at);
    await cleared(at);
    const asked = await ask(api, "/api/auth/sign-in/magic-link", { body: { email: person.email } });
    const token = await mailedToken(at.world, person.email);
    return async (later) => {
      await cleared(at);
      const body = { token };
      return answered(
        (await ask(later, "/api/auth/magic-link/confirm", { cookie: asked.cookie, body })).status,
      );
    };
  },
};

export const LINKS: readonly Link[] = [
  invitation,
  uploadLink,
  connectLink,
  deviceCode,
  resetMail,
  signInLink,
];
