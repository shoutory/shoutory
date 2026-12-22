import {
  type APIRequestContext,
  type Browser,
  type BrowserContext,
  expect,
  type Page,
} from "@playwright/test";
import { type createMember, memberHeaders, memberStatePath, signInWithCode } from "./journey";
import { waitForFreshCode } from "./restore";
import { setPreferences } from "./screens";
import { APP_ORIGIN } from "./stack";

// The people of the approval journeys. Only someone marked as needing approval is covered by a policy, and the founder,
// an Owner, never is, so the posts of these journeys are written by an invited, marked Editor.
type Session = Awaited<ReturnType<BrowserContext["storageState"]>>;
export type Member = Awaited<ReturnType<typeof createMember>> & {
  readonly label: string;
  readonly session: Session;
};

const EMPTY_STATE = { cookies: [], origins: [] };

// A second factor accepts a few codes in one 30-second step, so a member signs in with a code once and every later
// context carries that session.
export async function signedIn(browser: Browser, person: Omit<Member, "session">): Promise<Member> {
  await waitForFreshCode(memberStatePath(person.label));
  const context = await browser.newContext({
    storageState: EMPTY_STATE,
    extraHTTPHeaders: memberHeaders(person.label),
  });
  try {
    const page = await context.newPage();
    await setPreferences(page, "en", "light");
    await signInWithCode(page, person.account, person.secret);
    return { ...person, session: await context.storageState() };
  } finally {
    await context.close();
  }
}

export async function asMember<T>(
  browser: Browser,
  who: Member,
  use: (page: Page) => Promise<T>,
): Promise<T> {
  const context = await browser.newContext({
    storageState: who.session,
    extraHTTPHeaders: memberHeaders(who.label),
  });
  try {
    const page = await context.newPage();
    await setPreferences(page, "en", "light");
    return await use(page);
  } finally {
    await context.close();
  }
}

export async function memberId(request: APIRequestContext, workspace: string, name: string): Promise<string> {
  const members = await request.get(`/api/v1/workspaces/${workspace}/members?limit=100`);
  const list = ((await members.json()) as { data: { user_id: string; name: string }[] }).data;
  const found = list.find((member) => member.name === name)?.user_id;
  if (found === undefined) throw new Error(`${name} is not a member of the client workspace`);
  return found;
}

/** Marks a member as needing approval, as the workspace's Owner does on the members screen. */
export async function requireApproval(
  request: APIRequestContext,
  workspace: string,
  name: string,
): Promise<void> {
  const user = await memberId(request, workspace, name);
  const saved = await request.put(`/api/v1/workspaces/${workspace}/members/${user}/needs-approval`, {
    headers: { origin: APP_ORIGIN, "x-shoutory-client": "web" },
    data: { needs_approval: true },
  });
  expect(saved.status()).toBe(200);
}
