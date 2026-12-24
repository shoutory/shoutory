import { SealedSecret } from "@shoutory/core/crypto";
import { pepperVersion } from "@shoutory/core/crypto/digest";
import { EgressError } from "@shoutory/provider-sdk/egress/errors";
import { describe, expect, it } from "vitest";
import {
  challengeName,
  challengeValue,
  domainVerified,
  emailDomain,
  foldDomain,
  foldedAddress,
  provingPepper,
} from "./domains.js";

describe("folding a domain", () => {
  it.each([
    ["Example.COM", "example.com"],
    ["example.com.", "example.com"],
    ["EXAMPLE.com..", undefined],
    ["bücher.example", "xn--bcher-kva.example"],
    ["BÜCHER.Example.", "xn--bcher-kva.example"],
    ["xn--bcher-kva.example", "xn--bcher-kva.example"],
    [" example.com", undefined],
    ["example.com/path", undefined],
    ["user@example.com", undefined],
    ["127.0.0.1", undefined],
    ["localhost", undefined],
    ["", undefined],
  ])("%j becomes %j", (input, folded) => {
    expect(foldDomain(input)).toBe(folded);
  });

  it("makes the spellings of one name collide", () => {
    const names = ["Bücher.Example", "bücher.example.", "XN--BCHER-KVA.EXAMPLE"].map(foldDomain);
    expect(new Set(names).size).toBe(1);
  });
});

describe("checking a domain by its challenge record", () => {
  const TOKEN = "challenge-token-fixture-1";
  const asked: string[] = [];
  const records = (found: string[]) => async (name: string) => {
    asked.push(name);
    return found;
  };

  it("asks for the record on the challenge name of exactly that domain", async () => {
    expect(challengeName("home.example.test")).toBe("_shoutory-challenge.home.example.test");
    asked.length = 0;
    await domainVerified({ domain: "home.example.test", token: TOKEN, resolveTxt: records([]) });
    expect(asked).toEqual(["_shoutory-challenge.home.example.test"]);
  });

  it.each([
    ["the token itself", [TOKEN], true],
    ["the token among other records", ["v=spf1 -all", TOKEN], true],
    ["no record", [], false],
    ["another token", ["another-token"], false],
    ["the token with a suffix", [`${TOKEN}-extra`], false],
    ["the token with a prefix", [`x${TOKEN}`], false],
    ["the token in other case", [TOKEN.toUpperCase()], false],
  ])("with %s the answer is %s", async (_title, found, verified) => {
    expect(
      await domainVerified({ domain: "home.example.test", token: TOKEN, resolveTxt: records(found) }),
    ).toBe(verified);
  });

  it("a resolver that failed is a failed look, never 'not verified'", async () => {
    const failed = async () => {
      throw new EgressError({ class: "dns", host: "_shoutory-challenge.home.example.test" });
    };
    await expect(
      domainVerified({ domain: "home.example.test", token: TOKEN, resolveTxt: failed }),
    ).rejects.toMatchObject({ reason: "lookup_failed" });
  });

  it("an answer over the resolver's cap is a too-large failure, never 'not verified'", async () => {
    const tooBig = async () => {
      throw new EgressError({ class: "size_exceeded", host: "_shoutory-challenge.home.example.test" });
    };
    await expect(
      domainVerified({ domain: "home.example.test", token: TOKEN, resolveTxt: tooBig }),
    ).rejects.toMatchObject({ reason: "too_large" });
  });
});

it("a record made under a previous pepper proves the domain and names that pepper, over one look-up", async () => {
  const [now, before, gone] = ["now", "before", "gone"].map(
    (when) => new SealedSecret(`pepper-${when}-0123456789abcdef`),
  ) as [SealedSecret, SealedSecret, SealedSecret];
  const asked: string[] = [];
  const publishedUnder = (pepper: SealedSecret) =>
    provingPepper({
      organizationId: "org-1",
      domain: "home.example.test",
      peppers: [now, before],
      resolveTxt: async (name) => {
        asked.push(name);
        return [challengeValue(pepper, "org-1", "home.example.test")];
      },
    });
  expect(await publishedUnder(before)).toBe(pepperVersion(before));
  expect(asked).toHaveLength(1);
  expect(await publishedUnder(gone)).toBeUndefined();
});

describe("the domain of an email address", () => {
  it.each([
    ["Person@Home.Example.Test", "home.example.test"],
    ["person@bücher.example", "xn--bcher-kva.example"],
    ["a@b@home.example.test", undefined],
    ['"a@b"@home.example.test', undefined],
    ['"quoted"@home.example.test', undefined],
    ["no-at-sign.example.test", undefined],
    ["@home.example.test", undefined],
    ["person@", undefined],
    [`${"a".repeat(250)}@home.example.test`, undefined],
    ["person@home.example.test ", undefined],
    ["person@127.0.0.1", undefined],
  ])("%j has the domain %j", (email, domain) => {
    expect(emailDomain(email)).toBe(domain);
  });
});

describe("the address the database decides on", () => {
  it.each([
    ["Person@Home.Example.Test", "Person@home.example.test"],
    ["person@home.example.test.", "person@home.example.test"],
    ["person@bücher.example", "person@xn--bcher-kva.example"],
    ["a@b@home.example.test", undefined],
    ["no-at-sign.example.test", undefined],
    ["person@127.0.0.1", undefined],
  ])("%j is decided as %j", (email, folded) => {
    expect(foldedAddress(email)).toBe(folded);
  });
});
