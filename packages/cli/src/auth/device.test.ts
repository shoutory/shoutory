import { describe, expect, it } from "vitest";
import { fakeTransport, json } from "../../test/support/fakes.js";
import { discover, pollToken, requestCode } from "./device.js";

const server = new URL("https://example.test");
const auth = "https://example.test/api/auth";
const metadata = {
  issuer: auth,
  authorization_endpoint: `${auth}/oauth2/authorize`,
  token_endpoint: `${auth}/oauth2/token`,
  revocation_endpoint: `${auth}/oauth2/revoke`,
  device_authorization_endpoint: `${auth}/device/code`,
};
const code = {
  device_code: "devcode-1",
  user_code: "BCDFGHJK",
  verification_uri: "https://example.test/device",
  expires_in: 600,
  interval: 5,
};

const answering = (body: unknown) => ({ server, transport: fakeTransport(() => json(body)).transport });

describe("the server's sign-in description", () => {
  it("is accepted when it names the typed server", async () => {
    await expect(discover(answering(metadata))).resolves.toBeUndefined();
  });

  it("is refused when its issuer is another one", async () => {
    const other = { ...metadata, issuer: "https://other.example.test/api/auth" };
    await expect(discover(answering(other))).rejects.toThrow(/issuer/);
  });

  it.each([
    "authorization_endpoint",
    "token_endpoint",
    "revocation_endpoint",
    "device_authorization_endpoint",
  ])("is refused when its %s is on another origin", async (name) => {
    const other = { ...metadata, [name]: "https://other.example.test/x" };
    await expect(discover(answering(other))).rejects.toThrow(/origin/);
  });
});

describe("the address the person is sent to", () => {
  it("is refused when it is on another origin", async () => {
    const other = { ...code, verification_uri: "https://other.example.test/device" };
    await expect(requestCode(answering(other), ["posts:read"])).rejects.toThrow(/origin/);
  });

  it.each([
    "https://example.test/device?user_code=BCDFGHJK",
    "https://example.test/device#BCDFGHJK",
    "https://example.test/device/BCDF-GHJK",
    "https://someone@example.test/device",
  ])("is refused unless it is the plain device page: %s", async (address) => {
    const other = { ...code, verification_uri: address };
    await expect(requestCode(answering(other), ["posts:read"])).rejects.toThrow(/plain/);
  });

  it("is passed on as it was parsed", async () => {
    const other = { ...code, verification_uri: "HTTPS://EXAMPLE.test:443/a/../device" };
    await expect(requestCode(answering(other), ["posts:read"])).resolves.toMatchObject({
      verification_uri: "https://example.test/device",
    });
  });
});

const granted = { access_token: "tok-canary1", refresh_token: "ref-canary1", expires_in: 900 };
const pending = () => json({ error: "authorization_pending" }, 400);
const slow = () => json({ error: "slow_down" }, 400);
const timedOut = (): Response => {
  throw new DOMException("The operation timed out", "TimeoutError");
};

function polling(answers: (() => Response)[], otherwise: () => Response = () => json(granted)) {
  const { transport, requests } = fakeTransport(() => (answers.shift() ?? otherwise)());
  const waits: number[] = [];
  let time = 0;
  const clock = {
    now: () => time,
    sleep: (milliseconds: number) => {
      waits.push(milliseconds);
      time += milliseconds;
      return Promise.resolve();
    },
  };
  return { done: pollToken({ server, transport }, code, clock), waits, requests };
}

describe("waiting for the approval", () => {
  it.each([
    ["keeps the interval while it is pending", [pending, pending], [5000, 5000, 5000]],
    ["adds five seconds after slow_down, and keeps them", [slow, pending], [5000, 10_000, 10_000]],
    ["doubles the wait after a timeout", [timedOut, pending], [5000, 10_000, 10_000]],
    ["goes on after a 429", [() => json({}, 429)], [5000, 5000]],
    ["doubles the wait after a 5xx", [() => json({}, 503), pending], [5000, 10_000, 10_000]],
  ])("%s", async (_name, answers, expected) => {
    const { done, waits } = polling([...answers]);
    await expect(done).resolves.toEqual(granted);
    expect(waits).toEqual(expected);
  });

  it.each([
    ["the person refuses", "access_denied"],
    ["the server says the code expired", "expired_token"],
    ["the server refuses otherwise", "invalid_grant"],
  ])("stops when %s", async (_name, error) => {
    const { done, requests } = polling([() => json({ error }, 400)]);
    await expect(done).rejects.toMatchObject({ exit: 3 });
    expect(requests).toHaveLength(1);
  });

  it("stops when the code's life is over", async () => {
    const { done, requests } = polling([], pending);
    await expect(done).rejects.toThrow(/expired/);
    expect(requests).toHaveLength(119);
  });
});
