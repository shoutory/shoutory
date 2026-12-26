import { lookup as dnsLookup, Resolver } from "node:dns/promises";
import { isIP } from "node:net";

interface ResolvedAddress {
  readonly address: string;
  readonly family: 4 | 6;
}
export type Lookup = (hostname: string) => Promise<readonly ResolvedAddress[]>;

interface AddressQueries {
  resolve4(name: string): Promise<string[]>;
  resolve6(name: string): Promise<string[]>;
}

/** Where a name's addresses come from: the name server, asked over the network, and the system's own lookup. */
export interface NameSources {
  ask(): AddressQueries;
  readonly system: Lookup;
}

const QUERY_TIMEOUT_MS = 2_000;
const QUERY_TRIES = 2;
// How long the other family is waited for once one gave addresses.
const OTHER_FAMILY_MS = 500;

// The system lookup holds one of the few threads that files and password hashes need for as long as the name server
// keeps it waiting, so the name server is asked over the network instead.
export const systemNames: NameSources = {
  ask: () => new Resolver({ timeout: QUERY_TIMEOUT_MS, tries: QUERY_TRIES }),
  system: async (hostname) => {
    const answers = await dnsLookup(hostname, { all: true, verbatim: true });
    return answers.map(({ address, family }) => ({ address, family: family === 6 ? 6 : 4 }));
  },
};

const asFamily = (family: 4 | 6) => (addresses: string[]) =>
  addresses.map((address) => ({ address, family }));

const codeOf = (error: unknown) => (error as { code?: unknown }).code;

// Only a name server that says the name is not there, or has no address, is believed; anything else may pass.
function failureOf(name: string, errors: readonly unknown[]): unknown {
  const absent = errors.every((one) => codeOf(one) === "ENOTFOUND" || codeOf(one) === "ENODATA");
  if (absent) return errors.find((one) => codeOf(one) === "ENODATA") ?? errors[0];
  const passing = new Error(`no answer for ${name}`, { cause: errors[0] });
  return Object.assign(passing, { code: "EAI_AGAIN" });
}

// The addresses of both families; a family that stays silent beside one that answered is left behind.
async function askServer(queries: AddressQueries, name: string): Promise<readonly ResolvedAddress[]> {
  const families = [
    queries.resolve4(name).then(asFamily(4)),
    queries.resolve6(name).then(asFamily(6)),
  ] as const;
  const found: ResolvedAddress[][] = [[], []];
  families.forEach((family, at) => {
    // A family that failed is read from `all` below.
    family.then(
      (addresses) => (found[at] = addresses),
      () => undefined,
    );
  });
  const all = Promise.allSettled(families);
  let timer: NodeJS.Timeout | undefined;
  const enough = Promise.any(families).then(
    () => new Promise((done) => (timer = setTimeout(done, OTHER_FAMILY_MS))),
    () => all,
  );
  await Promise.race([all, enough]);
  clearTimeout(timer);
  const addresses = found.flat();
  if (addresses.length > 0) return addresses;
  const errors = (await all).flatMap((one) => (one.status === "rejected" ? [one.reason] : []));
  throw failureOf(name, errors);
}

// One system lookup at a time in the whole process: they share those threads.
let queued: Promise<unknown> = Promise.resolve();
function inTurn<T>(work: () => Promise<T>): Promise<T> {
  const next = queued.then(work);
  queued = Promise.allSettled([next]);
  return next;
}

/**
 * Asks the name server; only a name it does not know goes to the system's lookup, and only where the operator allows a
 * private range, since such a name is one of the operator's own.
 */
export function nameLookup(sources: NameSources, privateAllowed: boolean): Lookup {
  return async (hostname) => {
    const family = isIP(hostname);
    if (family !== 0) return [{ address: hostname, family: family === 6 ? 6 : 4 }];
    try {
      return await askServer(sources.ask(), hostname);
    } catch (error) {
      if (codeOf(error) !== "ENOTFOUND" || !privateAllowed) throw error;
      return inTurn(() => sources.system(hostname));
    }
  };
}
