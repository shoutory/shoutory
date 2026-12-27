import { describe, expect, it } from "vitest";
import { approvalDb } from "../support/approval-db.js";
import { IP, ownerCtx, plantDomain, plantProvider, plantSsoScene, requestId } from "../support/sso-seed.js";

const t = approvalDb();

const ADD = "SELECT app.sso_domain_add($1, $2, $3, $4) AS id";
const VERIFY = "SELECT app.sso_domain_mark_verified($1, $2, $3, $4)";

async function scene() {
  return t.admin(async (client) => {
    const s = await plantSsoScene(client);
    await plantProvider(client, s.org);
    await plantProvider(client, s.otherOrg);
    return s;
  });
}

describe("verified domains: one organization, the first to verify", () => {
  it("a second organization cannot verify a domain the first has verified, and the refusal names nobody", async () => {
    const s = await scene();
    const first = await t.admin((c) => plantDomain(c, s.org, s.otherDomain, { verified: true }));
    const second = await t.admin((c) => plantDomain(c, s.otherOrg, s.otherDomain, { verified: false }));
    const refused = await t.exec(ownerCtx(s.otherOwner), VERIFY, [s.otherOrg, second, requestId(), IP]);
    expect(first).toBeTruthy();
    expect(refused.error?.code).toBe("SH409");
    expect(refused.error?.message).toBe("sso_domain_mark_verified: domain_taken");
    expect(JSON.stringify(refused.error)).not.toContain(s.org);
  });

  it("unverified rows may repeat across organizations, and each organization lists the domain once", async () => {
    const s = await scene();
    await t.admin((c) => plantDomain(c, s.org, s.domain, { verified: false }));
    const other = await t.exec(ownerCtx(s.otherOwner), ADD, [s.otherOrg, s.domain, requestId(), IP]);
    const again = await t.exec(ownerCtx(s.owner), ADD, [s.org, s.domain, requestId(), IP]);
    expect(other.error).toBeUndefined();
    expect(again.error?.code).toBe("SH409");
  });

  it("two verifications of one domain at once leave exactly one verified row", async () => {
    const s = await scene();
    const a = await t.admin((c) => plantDomain(c, s.org, s.domain, { verified: false }));
    const b = await t.admin((c) => plantDomain(c, s.otherOrg, s.domain, { verified: false }));
    const [x, y] = await Promise.all([
      t.exec(ownerCtx(s.owner), VERIFY, [s.org, a, requestId(), IP]),
      t.exec(ownerCtx(s.otherOwner), VERIFY, [s.otherOrg, b, requestId(), IP]),
    ]);
    const verified = await t.rows(
      "SELECT count(*)::int AS n FROM app.organization_sso_domains WHERE domain = $1 AND verified_at IS NOT NULL",
      [s.domain],
    );
    expect([x.error, y.error].filter((e) => e !== undefined)).toHaveLength(1);
    expect(verified).toEqual([{ n: 1 }]);
  });

  it("the index that decides it is partial: it covers verified rows only", async () => {
    await scene();
    const def = await t.rows(
      `SELECT indexdef FROM pg_indexes WHERE schemaname = 'app' AND tablename = 'organization_sso_domains'
         AND indexdef ILIKE '%UNIQUE%' AND indexdef ILIKE '%verified_at IS NOT NULL%'`,
    );
    expect(def).toHaveLength(1);
  });
});

describe("domains are stored folded", () => {
  it.each([
    ["upper case", "Example.Test"],
    ["a trailing dot", "example.test."],
    ["a unicode name", "bücher.example.test"],
    ["a leading space", " example.test"],
    ["an address with a path", "example.test/path"],
    ["an empty name", ""],
  ])("%s is refused as it is", async (_title, domain) => {
    const s = await scene();
    const added = await t.exec(ownerCtx(s.owner), ADD, [s.org, domain, requestId(), IP]);
    expect(added.error?.code).toBe("22023");
  });

  it("a folded name is accepted", async () => {
    const s = await scene();
    const added = await t.exec(ownerCtx(s.owner), ADD, [
      s.org,
      "xn--bcher-kva.example.test",
      requestId(),
      IP,
    ]);
    expect(added.error).toBeUndefined();
  });
});

const LAPSE = "SELECT app.sso_domain_reverify_fail($1, $2, $3)";
const lapse = (s: Awaited<ReturnType<typeof scene>>) =>
  t.exec(
    { principalKind: "job", principalId: s.owner, jobPurpose: "sso_domain_reverify" },
    LAPSE,
    [s.org, s.domain, requestId()],
    "worker",
  );
const droppedMails = async (s: Awaited<ReturnType<typeof scene>>) =>
  (
    await t.rows(
      `SELECT o.recipient FROM app.email_outbox o JOIN auth."user" u ON u.email = o.recipient
        WHERE o.template = 'sso_enforcement_dropped' AND u.id = ANY($1) ORDER BY o.recipient`,
      [[s.owner, s.owner2, s.owner3]],
    )
  ).map((r) => r.recipient as string);

describe("the count of people on a domain", () => {
  it("counts them up to a cap, however many members the domain has", async () => {
    const s = await scene();
    await t.admin(async (c) => {
      await plantDomain(c, s.org, s.domain, { verified: true });
      await c.query(
        `INSERT INTO auth."user" (name, email) SELECT 'bulk', 'bulk-' || g || '@' || $1::text FROM generate_series(1, 1100) AS g`,
        [s.domain],
      );
      await c.query(
        `INSERT INTO app.organization_members (organization_id, user_id, org_role)
         SELECT $1, u.id, 'member' FROM auth."user" AS u WHERE u.email LIKE 'bulk-%@' || $2::text`,
        [s.org, s.domain],
      );
    });
    const read = await t.exec(ownerCtx(s.owner), "SELECT app.sso_config($1) AS shown", [s.org]);
    const shown = read.rows[0]?.shown as { domains: { people: number }[] };
    expect(shown.domains[0]?.people).toBe(1000);
  });
});

describe("the count of people on a domain stays inside the organization", () => {
  const peopleOf = async (who: string, org: string) => {
    const read = await t.exec(ownerCtx(who), "SELECT app.sso_config($1) AS shown", [org]);
    return read.rows[0]?.shown as { domains: { domain: string; people: number | null }[] } | undefined;
  };
  const addMembers = (org: string, domain: string, count: number, label: string) =>
    t.admin(async (c) => {
      await c.query(
        `INSERT INTO auth."user" (name, email) SELECT 'p', $3 || '-' || g || '@' || $1::text FROM generate_series(1, $2::int) AS g`,
        [domain, count, label],
      );
      await c.query(
        `INSERT INTO app.organization_members (organization_id, user_id, org_role)
         SELECT $1, u.id, 'member' FROM auth."user" AS u WHERE u.email LIKE $2 || '-%@' || $3::text`,
        [org, label, domain],
      );
    });

  it("an unverified domain shows no count, whoever has an account on it", async () => {
    const s = await scene();
    await t.admin((c) => plantDomain(c, s.org, s.domain, { verified: false }));
    await addMembers(s.org, s.domain, 2, "unverified");
    const shown = await peopleOf(s.owner, s.org);
    expect(shown?.domains).toEqual([expect.objectContaining({ domain: s.domain, people: null })]);
  });

  it("a verified domain counts only the members of the calling organization, not another organization's users", async () => {
    const s = await scene();
    await t.admin((c) => plantDomain(c, s.org, s.domain, { verified: true }));
    await addMembers(s.org, s.domain, 2, "mine");
    await addMembers(s.otherOrg, s.domain, 3, "theirs");
    await t.admin((c) =>
      c.query(`INSERT INTO auth."user" (name, email) VALUES ('p', 'nobody@' || $1::text)`, [s.domain]),
    );
    const shown = await peopleOf(s.owner, s.org);
    expect(shown?.domains).toEqual([expect.objectContaining({ domain: s.domain, people: 2 })]);
  });

  it("an Owner of another organization is refused the panel and sees no count", async () => {
    const s = await scene();
    await t.admin((c) => plantDomain(c, s.org, s.domain, { verified: true }));
    const read = await t.exec(ownerCtx(s.otherOwner), "SELECT app.sso_config($1) AS shown", [s.org]);
    expect([read.error?.code, read.rows]).toEqual(["42501", []]);
  });
});

describe("a domain's verification lapses", () => {
  it("a failed re-verification of an enforced domain drops enforcement and mails every Owner", async () => {
    const s = await scene();
    await t.admin((c) => plantDomain(c, s.org, s.domain, { verified: true, enforced: true }));
    const lapsed = await lapse(s);
    const row = await t.rows(
      "SELECT enforced, verified_at FROM app.organization_sso_domains WHERE domain = $1",
      [s.domain],
    );
    expect([lapsed.error, row, (await droppedMails(s)).length]).toEqual([
      undefined,
      [{ enforced: false, verified_at: null }],
      3,
    ]);
  });

  it("a failed re-verification of a domain that was not enforced mails nobody", async () => {
    const s = await scene();
    await t.admin((c) => plantDomain(c, s.org, s.domain, { verified: true, enforced: false }));
    const lapsed = await lapse(s);
    expect([lapsed.error, await droppedMails(s)]).toEqual([undefined, []]);
  });

  it("once the first organization's verification has lapsed, another organization can verify the domain", async () => {
    const s = await scene();
    await t.admin((c) => plantDomain(c, s.org, s.domain, { verified: true }));
    const waiting = await t.admin((c) => plantDomain(c, s.otherOrg, s.domain, { verified: false }));
    const lapsed = await t.exec(
      { principalKind: "job", principalId: s.owner, jobPurpose: "sso_domain_reverify" },
      "SELECT * FROM app.sso_domain_reverify_fail($1, $2, $3)",
      [s.org, s.domain, requestId()],
      "worker",
    );
    const verified = await t.exec(ownerCtx(s.otherOwner), VERIFY, [s.otherOrg, waiting, requestId(), IP]);
    expect([lapsed.error, verified.error]).toEqual([undefined, undefined]);
  });

  it("a passing re-verification stamps the check and changes nothing else", async () => {
    const s = await scene();
    await t.admin((c) => plantDomain(c, s.org, s.domain, { verified: true, enforced: true }));
    const kept = await t.exec(
      { principalKind: "job", principalId: s.owner, jobPurpose: "sso_domain_reverify" },
      "SELECT app.sso_domain_reverify_ok($1, $2)",
      [s.org, s.domain],
      "worker",
    );
    const row = await t.rows(
      "SELECT enforced, verified_at IS NOT NULL AS verified, last_reverified_at IS NOT NULL AS stamped FROM app.organization_sso_domains WHERE domain = $1",
      [s.domain],
    );
    expect(kept.error).toBeUndefined();
    expect(row).toEqual([{ enforced: true, verified: true, stamped: true }]);
  });
});
