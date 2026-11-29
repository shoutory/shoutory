// No repository imports, so Node can load this file as it is (the contract test does).
import dns from "node:dns";

const LOOPBACK = "127.0.0.1";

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
