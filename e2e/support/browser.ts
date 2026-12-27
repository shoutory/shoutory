// The browser of a run that is not the Chromium of every run: served from the pinned Playwright image, named by two
// variables the weekly workflow sets.
export interface OtherBrowser {
  readonly name: "firefox" | "webkit";
  readonly wsEndpoint: string;
}

export function otherBrowser(env: NodeJS.ProcessEnv = process.env): OtherBrowser | undefined {
  const name = env.SHOUTORY_E2E_BROWSER;
  if (!name) return undefined;
  if (name !== "firefox" && name !== "webkit") {
    throw new Error(`SHOUTORY_E2E_BROWSER must be firefox or webkit, not "${name}"`);
  }
  const wsEndpoint = env.SHOUTORY_E2E_BROWSER_WS;
  if (!wsEndpoint) throw new Error("SHOUTORY_E2E_BROWSER_WS must name the server of that browser");
  return { name, wsEndpoint };
}
