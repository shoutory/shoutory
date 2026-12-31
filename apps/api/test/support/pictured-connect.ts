import { randomUUID } from "node:crypto";
import { SealedSecret } from "@shoutory/core/crypto";
import type { ConnectAdapter, ProviderAdapter } from "@shoutory/provider-sdk/adapter";
import { manifestSchema } from "@shoutory/provider-sdk/manifest";
import { fixtureOAuthManifest } from "@shoutory/testkit/fixture-oauth/manifest";
import { startFixtureOAuthSimulator } from "@shoutory/testkit/fixture-oauth/simulator";
import { createFixtureAdapter } from "@shoutory/testkit/fixture-provider/adapter";
import { expect } from "vitest";
import { type Fixture, PEPPER } from "../integration/auth/harness.js";
import { FAKE_CLIENT } from "./oauth-fake.js";
import { type PictureNet, pictureNet } from "./picture-net.js";

/** A network that names the address of an account's picture, and the whole connect of one such account. */
export const PICTURED = "fixture_oauth_pictured";

export const picturedManifest = manifestSchema.parse({
  ...fixtureOAuthManifest,
  id: PICTURED,
  providerDefault: { max_length: 280, sensitive: false, tag: "x" },
});

export interface Pictured {
  readonly net: PictureNet;
  readonly provider: { adapter: ProviderAdapter; manifest: typeof picturedManifest };
  /** What a fixture needs so that the connect routes exist and reach the picture network. */
  options(): {
    mediaImportFetch: PictureNet["egress"];
    channels: {
      providers: Record<string, Pictured["provider"]>;
      fetch: typeof fetch;
      fetchFor: () => typeof fetch;
      pepper: SealedSecret;
    };
  };
  /** One whole connect of an account whose picture is at `address`. */
  connect(
    fx: Fixture,
    cookie: string,
    workspace: string,
    address: string,
  ): Promise<{ channel: string; reason: string | null }>;
  close(): Promise<void>;
}

export async function picturedProvider(): Promise<Pictured> {
  const sim = await startFixtureOAuthSimulator({ now: () => new Date() });
  const net = await pictureNet();
  let address = "";
  const real = createFixtureAdapter({ baseUrl: sim.url, clientId: FAKE_CLIENT, issuer: sim.url });
  const connect = real.connect as Required<ConnectAdapter>;
  const adapter: ProviderAdapter = {
    ...real,
    connect: {
      ...connect,
      async identity(context, input) {
        const answer = await connect.identity(context, input);
        if (!answer.ok || answer.identity === undefined) return answer;
        return { ...answer, identity: { ...answer.identity, avatar: address } };
      },
    },
  };
  const provider = { adapter, manifest: picturedManifest };
  const through = net.apart(fetch);
  return {
    net,
    provider,
    options: () => ({
      mediaImportFetch: net.egress,
      channels: {
        providers: { [PICTURED]: provider },
        fetch: through,
        fetchFor: () => through,
        pepper: new SealedSecret(PEPPER),
      },
    }),
    async connect(fx, cookie, workspace, pictureAt) {
      address = pictureAt;
      await fx.admin((c) =>
        c.query("DELETE FROM app.rate_buckets WHERE scope IN ('connect_start', 'connect_callback')"),
      );
      const started = await fx.request(`/api/v1/workspaces/${workspace}/connect/${PICTURED}/start`, {
        method: "POST",
        headers: { "idempotency-key": randomUUID(), cookie },
        body: {},
      });
      const url = ((await started.json()) as { data: { authorize_url: string } }).data.authorize_url;
      const approved = (await fetch(url, { redirect: "manual" })).headers.get("location") ?? "";
      const done = await fx.request(
        `/api/v1/connect/${PICTURED}/callback?${new URL(approved).searchParams}`,
        { headers: { cookie } },
      );
      const landed = new URL(done.headers.get("location") ?? "", "https://app.example.test").searchParams;
      expect(net.strays).toEqual([]);
      return { channel: landed.get("channel") ?? "", reason: landed.get("reason") };
    },
    async close() {
      await sim.close();
      await net.close();
    },
  };
}
