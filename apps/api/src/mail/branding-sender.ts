import type { SealedSecret } from "@shoutory/core/crypto";
import { pepperDigest } from "@shoutory/core/crypto/digest";
import { EgressError } from "@shoutory/provider-sdk/egress/errors";
import { checkMailDns, type MailRecord } from "./dns-check.js";

// An organization may send client mail from its own address only after it proves it owns the domain (a record only it
// can know), and the domain has SPF and DKIM, because a record that already exists proves nothing about who asks.
// The value is worked out from the pepper, never stored, and an organization's value is never another's.
interface SenderChallenge {
  readonly name: string;
  readonly value: string;
}

const domainOf = (address: string): string => address.slice(address.lastIndexOf("@") + 1).toLowerCase();

export const senderChallenge = (
  pepper: SealedSecret,
  organizationId: string,
  address: string,
): SenderChallenge => {
  const domain = domainOf(address);
  return {
    name: `_shoutory-sender.${domain}`,
    value: `shoutory-sender=${pepperDigest(pepper, "branding_sender", `${organizationId}:${domain}`)}`,
  };
};

interface SenderRecord {
  readonly kind: "ownership" | "SPF" | "DKIM";
  readonly state: MailRecord["state"];
  readonly name: string;
}

type SenderStatus = "verified" | "not_verified" | "unknown";

export interface SenderCheck {
  readonly status: SenderStatus;
  readonly records: readonly SenderRecord[];
  readonly challenge: SenderChallenge;
}

interface SenderCheckInput {
  readonly organizationId: string;
  readonly address: string;
  readonly pepper: SealedSecret;
  /** A record published before a pepper change still proves the domain. */
  readonly previousPeppers?: readonly SealedSecret[] | undefined;
  readonly resolveTxt: (name: string) => Promise<string[]>;
  readonly dkimSelector: string | undefined;
}

// A name that fails to resolve is "unchecked", which is neither present nor missing.
async function ownership(input: SenderCheckInput, challenge: SenderChallenge): Promise<SenderRecord> {
  const older = (input.previousPeppers ?? []).map(
    (pepper) => senderChallenge(pepper, input.organizationId, input.address).value,
  );
  try {
    const found = await input.resolveTxt(challenge.name);
    return {
      kind: "ownership",
      state: [challenge.value, ...older].some((value) => found.includes(value)) ? "present" : "missing",
      name: challenge.name,
    };
  } catch (error) {
    if (!(error instanceof EgressError)) throw error;
    return { kind: "ownership", state: "unchecked", name: challenge.name };
  }
}

// Missing, or nothing to look for (no DKIM selector), means it is not verified; a lookup that failed leaves it unknown.
function statusOf(records: readonly SenderRecord[]): SenderStatus {
  if (records.some((r) => r.state === "missing" || r.state === "not_checked")) return "not_verified";
  return records.some((r) => r.state === "unchecked") ? "unknown" : "verified";
}

export async function checkSender(input: SenderCheckInput): Promise<SenderCheck> {
  const challenge = senderChallenge(input.pepper, input.organizationId, input.address);
  const joined = async (name: string) => (await input.resolveTxt(name)).map((record) => [record]);
  const [owned, dns] = await Promise.all([
    ownership(input, challenge),
    checkMailDns({ from: input.address, dkimSelector: input.dkimSelector }, joined),
  ]);
  const mail = dns.records.flatMap((r): SenderRecord[] =>
    r.kind === "DMARC" ? [] : [{ kind: r.kind, state: r.state, name: r.name }],
  );
  const records = [owned, ...mail];
  return { status: statusOf(records), records, challenge };
}
