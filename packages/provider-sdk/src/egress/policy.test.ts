import { describe, expect, it, vi } from "vitest";
import { egressFetch } from "./client.js";
import { EgressError } from "./errors.js";
import { checkUrl, createOperatorPolicy } from "./policy.js";

const userUrl = { kind: "user_url" } as const;
const strict = createOperatorPolicy({ allowCidrs: [] });

const dnsError = (code: string) => Object.assign(new Error(code), { code });
const fails = (code: string) => () => Promise.reject(dnsError(code));
const gives = (address: string) => () => Promise.resolve([address]);
const silent = () => new Promise<string[]>(() => undefined);

function named(families: { resolve4: () => Promise<string[]>; resolve6: () => Promise<string[]> }) {
  const system = vi.fn(async () => [{ address: "10.0.0.9", family: 4 as const }]);
  const policy = (allowCidrs: string[]) =>
    createOperatorPolicy({ allowCidrs, names: { ask: () => families, system } });
  return { system, policy };
}

describe("how a name is looked up", () => {
  it("takes the addresses the name server gives and leaves the system lookup alone", async () => {
    const { system, policy } = named({ resolve4: gives("93.184.216.34"), resolve6: gives("2606:2800::1") });
    await expect(policy(["10.0.0.0/8"]).lookup("a.example.test")).resolves.toEqual([
      { address: "93.184.216.34", family: 4 },
      { address: "2606:2800::1", family: 6 },
    ]);
    expect(system).not.toHaveBeenCalled();
  });

  it.each(["ETIMEOUT", "ESERVFAIL", "EREFUSED", "ECONNREFUSED"])(
    "a name with no answer (%s) never reaches the system lookup and reads as a passing failure",
    async (code) => {
      const { system, policy } = named({ resolve4: fails(code), resolve6: fails(code) });
      await expect(policy(["10.0.0.0/8"]).lookup("a.example.test")).rejects.toMatchObject({
        code: "EAI_AGAIN",
      });
      expect(system).not.toHaveBeenCalled();
    },
  );

  it("asks the system for a name that does not exist only where a private range is allowed", async () => {
    const { system, policy } = named({ resolve4: fails("ENOTFOUND"), resolve6: fails("ENOTFOUND") });
    await expect(policy([]).lookup("db.internal")).rejects.toMatchObject({ code: "ENOTFOUND" });
    expect(system).not.toHaveBeenCalled();
    await expect(policy(["10.0.0.0/8"]).lookup("db.internal")).resolves.toEqual([
      { address: "10.0.0.9", family: 4 },
    ]);
    expect(system).toHaveBeenCalledWith("db.internal");
  });

  it("does not ask the system for a name that exists without an address", async () => {
    const { system, policy } = named({ resolve4: fails("ENODATA"), resolve6: fails("ENOTFOUND") });
    await expect(policy(["10.0.0.0/8"]).lookup("a.example.test")).rejects.toMatchObject({ code: "ENODATA" });
    expect(system).not.toHaveBeenCalled();
  });
});

describe("what a lookup leaves alone", () => {
  it("asks the system one name at a time, also after one failed", async () => {
    const { system, policy } = named({ resolve4: fails("ENOTFOUND"), resolve6: fails("ENOTFOUND") });
    const open = policy(["10.0.0.0/8"]);
    let running = 0;
    let most = 0;
    system.mockImplementation(async () => {
      running += 1;
      most = Math.max(most, running);
      await new Promise((done) => setTimeout(done, 5));
      running -= 1;
      throw dnsError("ENOTFOUND");
    });
    await Promise.allSettled(["a.internal", "b.internal", "c.internal"].map((host) => open.lookup(host)));
    expect([system.mock.calls.length, most]).toEqual([3, 1]);
  });

  it("is not held by a family that never answers beside one that gave an address", async () => {
    const { policy } = named({ resolve4: gives("93.184.216.34"), resolve6: silent });
    await expect(policy([]).lookup("a.example.test")).resolves.toEqual([
      { address: "93.184.216.34", family: 4 },
    ]);
  });

  it("gives an address literal back without asking anyone", async () => {
    const { system, policy } = named({ resolve4: fails("ENOTFOUND"), resolve6: fails("ENOTFOUND") });
    await expect(policy([]).lookup("93.184.216.34")).resolves.toEqual([
      { address: "93.184.216.34", family: 4 },
    ]);
    expect(system).not.toHaveBeenCalled();
  });

  it("a name server that refuses fails the call as dns, with nothing sent", async () => {
    const { policy } = named({ resolve4: fails("EREFUSED"), resolve6: fails("EREFUSED") });
    const call = egressFetch(
      { url: "https://a.example.test/in" },
      { request: userUrl, operator: policy([]) },
    );
    await expect(call).rejects.toMatchObject({ class: "dns", effect: "none" });
  });
});

describe("the operator allowlist", () => {
  const allowTen = createOperatorPolicy({ allowCidrs: ["10.0.0.0/8"] });

  it.each([
    ["::ffff:10.0.0.1", true],
    ["2002:0a00::1", false],
    ["64:ff9b::a00:1", false],
  ])("allow 10.0.0.0/8 admits only the mapped form: %s is %s", (address, admitted) => {
    expect(allowTen.allows(address)).toBe(admitted);
  });
});

describe("the egress URL check", () => {
  it.each([
    ["decimal", "https://2130706433/"],
    ["hex", "https://0x7f000001/"],
    ["octal", "https://0177.0.0.1/"],
    ["short form", "https://127.1/"],
    ["userinfo before a literal", "https://example.com@127.0.0.1/"],
    ["userinfo with a password", "https://user:secret-1@example.com/"],
    ["bracketed mapped v6", "https://[::ffff:7f00:1]/"],
    ["metadata", "https://169.254.169.254/latest/meta-data/"],
    ["a scheme other than https", "http://example.com/"],
    ["file scheme", "file:///etc/hosts"],
    ["a port other than 443", "https://example.com:8443/"],
    ["port 80 under a default policy", "https://example.com:80/"],
  ])("an IP literal or URL form is refused: %s", (_name, url) => {
    expect(() => checkUrl(url, userUrl, strict)).toThrow(EgressError);
  });

  it("accepts a plain public https URL", () => {
    expect(checkUrl("https://example.com/path?q=1", userUrl, strict).hostname).toBe("example.com");
  });

  it("a host not in egressHosts is refused for a provider policy", () => {
    const provider = { kind: "provider", egressHosts: ["api.example.com"] } as const;
    expect(checkUrl("https://api.example.com/v1", provider, strict).hostname).toBe("api.example.com");
    expect(() => checkUrl("https://other.example.com/v1", provider, strict)).toThrow(EgressError);
  });
});

// Nothing the instance answers (a redirect, a discovery document) can widen the stored host.
describe("an instance request reaches only the channel's own stored host", () => {
  const own = { kind: "instance", host: "social.example" } as const;

  it("accepts its own host", () => {
    expect(checkUrl("https://social.example/api/v2/instance", own, strict).hostname).toBe("social.example");
  });

  it.each([
    ["another host", "https://other.example/api/v2/instance"],
    ["a sub-domain of its own host", "https://evil.social.example/"],
    ["its own host as a sub-domain of another", "https://social.example.evil.test/"],
  ])("refuses %s with host_not_allowed", (_name, url) => {
    expect(() => checkUrl(url, own, strict)).toThrow(expect.objectContaining({ class: "host_not_allowed" }));
  });
});

describe("the operator allowlist (one policy for every user URL)", () => {
  const selfHost = createOperatorPolicy({ allowCidrs: ["10.0.0.0/8", "127.0.0.1/32"] });

  it.each([
    ["10.1.1.1", true],
    ["127.0.0.1", true],
    ["192.168.1.1", false],
    ["8.8.8.8", true],
    ["169.254.169.254", false],
    ["fe80::1", false],
    ["::ffff:169.254.169.254", false],
  ])("allows(%s) is %s with the listed CIDRs", (address, expected) => {
    expect(selfHost.allows(address)).toBe(expected);
  });

  it("an empty allowlist refuses every private range", () => {
    expect(strict.allows("10.1.1.1")).toBe(false);
    expect(strict.allows("127.0.0.1")).toBe(false);
  });

  it("metadata and link-local never pass, even under a CIDR that covers them", () => {
    const wide = createOperatorPolicy({ allowCidrs: ["0.0.0.0/0", "::/0"] });
    expect(wide.allows("10.0.0.1")).toBe(true);
    expect(wide.allows("169.254.169.254")).toBe(false);
    expect(wide.allows("fe80::1")).toBe(false);
    expect(wide.allows("fd00:ec2::254")).toBe(false);
  });

  it.each(["169.254.0.0/16", "fe80::/10", "::ffff:169.254.169.254/128"])(
    "a metadata or link-local entry %s is refused when the policy is built",
    (cidr) => {
      expect(() => createOperatorPolicy({ allowCidrs: [cidr] })).toThrow();
    },
  );

  it.each(["168.63.129.16", "100.100.100.200", "192.0.0.192"])(
    "the metadata host %s is refused under a wide allowlist and cannot be listed",
    (address) => {
      const wide = createOperatorPolicy({ allowCidrs: ["0.0.0.0/0"] });
      expect(wide.allows(address)).toBe(false);
      expect(() => createOperatorPolicy({ allowCidrs: [`${address}/32`] })).toThrow();
    },
  );

  it("no request input widens the policy", () => {
    const hostile = { kind: "user_url", allowCidrs: ["10.0.0.0/8"], allowPrivate: true } as never;
    expect(() => checkUrl("https://10.0.0.1/", hostile, strict)).toThrow(EgressError);
  });
});
