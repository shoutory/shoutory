// No repository imports, so Node can load this file as it is (the contract test does).
import dns from "node:dns";

const LOOPBACK = "127.0.0.1";

/**
 * The browser maps the app's `.test` name through its own resolver rules, but the requests made from Node (`page.request`,
 * `request`, `route.fetch`) are made by Playwright's client, which resolves names with `dns.promises.lookup`
 * (playwright-core 1.65.1, coreBundle.js `dualStackLookup`) and finds no such name. This sends the app's name to the
 * loopback address, where the stack's https port is published.
 */
export function routeAppNameToLoopback(host: string): void {
  const resolve = dns.promises.lookup;
  dns.promises.lookup = ((name: string, options?: unknown) =>
    resolve(name === host ? LOOPBACK : name, options as never)) as typeof resolve;
}

/** Fails at start-up, not in a journey, when Node's own requests cannot reach the app by its name. */
export async function assertAppNameResolves(host: string): Promise<void> {
  const advice = `${host} does not resolve to ${LOOPBACK}: the dns.promises.lookup patch in e2e/playwright.config.ts is missing, or Playwright no longer resolves names with it`;
  let found: { address: string };
  try {
    found = await dns.promises.lookup(host);
  } catch (cause) {
    throw new Error(advice, { cause });
  }
  if (found.address !== LOOPBACK) throw new Error(advice);
}
