import { tmpdir } from "node:os";
import { SealedSecret } from "@shoutory/core/crypto";
import { createOperatorPolicy } from "@shoutory/provider-sdk/egress/policy";
import { type RegisteredRoute, registeredRoutes } from "../../src/http/define-route.js";
import { createFsDriver } from "../../src/storage/fs-driver.js";
import { offlineApp } from "./offline-app.js";

const unused = () => Promise.reject(new Error("a route list asks nothing of its collaborators"));

// A route that needs a collaborator is registered only when it is given, so every collaborator is. The two apps differ
// in the signer of uploads alone, which swaps the routes a file is sent through.
export function everyRoute(): readonly RegisteredRoute[] {
  const storage = createFsDriver(tmpdir());
  const all = {
    storage,
    ledger: storage,
    scratchDir: tmpdir(),
    mediaImportFetch: unused,
    feedFetch: unused,
    shortenerFetch: unused,
    targetFetch: () => unused,
    ai: { egress: unused, operator: createOperatorPolicy({ allowCidrs: [] }), localServers: [] },
    webhooks: { fetch: unused, lookup: unused },
    channels: { providers: {}, fetch: unused, pepper: new SealedSecret("pepper-for-the-route-list-1") },
    events: { subscribe: unused } as never,
    statusToken: new SealedSecret("status-token-for-the-route-list-1"),
  };
  const presigner = { origins: [], presignPut: unused, presignPart: unused };
  const found = [offlineApp(all), offlineApp({ ...all, presigner })].flatMap((app) => registeredRoutes(app));
  return [...new Map(found.map((route) => [`${route.method} ${route.path}`, route])).values()];
}
