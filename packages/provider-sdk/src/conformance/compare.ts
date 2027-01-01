import { isKeptKey } from "./recorded/live.js";
import { REDACTED, type RecordedExchange } from "./recorded/scrubber.js";

// A member whose value is a code the adapter's error mapping reads, so a different value is a different answer.
const ERROR_CODE_MEMBERS = ["code", "error_code", "error"];

const escapePattern = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// A segment holding a redacted value stands for any text at that place.
function segmentMatches(recorded: string, actual: string): boolean {
  if (!recorded.includes(REDACTED)) return recorded === actual;
  const pattern = recorded.split(REDACTED).map(escapePattern).join(".+");
  return new RegExp(`^${pattern}$`).test(actual);
}

// A host a recording could not keep is no valid URL as written, and hosts are not compared.
const REDACTED_HOST = /^(https?:\/\/)\[redacted\](?=[/?#:]|$)/;

function pathMatches(recorded: string, actual: string): boolean {
  const left = new URL(recorded.replace(REDACTED_HOST, "$1host.invalid")).pathname.split("/");
  const right = new URL(actual).pathname.split("/");
  return (
    left.length === right.length && left.every((part, index) => segmentMatches(part, right[index] ?? ""))
  );
}

function kindOf(value: unknown): string {
  if (value === null) return "null";
  return Array.isArray(value) ? "array" : typeof value;
}

function parsed(text: string | undefined): unknown {
  if (text === undefined || text === "") return undefined;
  try {
    return JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

// A live recording holds one placeholder for the keys of an object it could not keep; the answer's first such key
// stands for it.
function underPlaceholder(
  recorded: Record<string, unknown>,
  answer: Record<string, unknown>,
): Record<string, unknown> {
  if (!(REDACTED in recorded)) return answer;
  const members = new Map<string, unknown>();
  for (const [key, member] of Object.entries(answer)) {
    const name = isKeptKey(key) ? key : REDACTED;
    if (!members.has(name)) members.set(name, member);
  }
  return Object.fromEntries(members);
}

function differences(recorded: unknown, actual: unknown, where: string, failing: boolean): string[] {
  const kind = kindOf(recorded);
  if (kind !== kindOf(actual)) return [`${where} is ${kindOf(actual)}, recorded ${kind}`];
  if (Array.isArray(recorded) && Array.isArray(actual)) {
    if (recorded.length === 0 || actual.length === 0)
      return recorded.length === actual.length
        ? []
        : [`${where} is ${actual.length === 0 ? "empty" : "not empty"}`];
    // Every place both lists hold is compared. How long a list is can be the server's own data (its rules, the sizes of
    // a picture), so a difference of length alone is none.
    return recorded
      .slice(0, actual.length)
      .flatMap((one, index) => differences(one, actual[index], `${where}[${index}]`, failing));
  }
  if (typeof recorded !== "object" || recorded === null || typeof actual !== "object" || actual === null)
    return [];
  const left = recorded as Record<string, unknown>;
  const right = underPlaceholder(left, actual as Record<string, unknown>);
  const names = new Set([...Object.keys(left), ...Object.keys(right)]);
  return [...names].flatMap((name) => {
    if (!(name in left)) return [`${where}.${name} is not recorded`];
    if (!(name in right)) return [`${where}.${name} is missing, recorded`];
    const here = `${where}.${name}`;
    const codeDiffers =
      failing &&
      ERROR_CODE_MEMBERS.includes(name) &&
      (typeof left[name] === "string" || typeof left[name] === "number") &&
      left[name] !== REDACTED &&
      left[name] !== right[name];
    return [
      ...(codeDiffers ? [`${here} is another error code`] : []),
      ...differences(left[name], right[name], here, failing),
    ];
  });
}

// Exchanges match in order by method plus path template; the answer matches in status, JSON member names and
// types, and the error code member. Hosts differ between a live service and a simulator and are not compared.
export function compareExchanges(
  recorded: readonly RecordedExchange[],
  actual: readonly RecordedExchange[],
): string[] {
  if (recorded.length !== actual.length)
    return [`${actual.length} exchanges were made, ${recorded.length} recorded`];
  return recorded.flatMap((one, index) => {
    const other = actual[index];
    if (!other) return [];
    const at = `exchange ${index}`;
    if (one.request.method !== other.request.method)
      return [`${at} is ${other.request.method}, recorded ${one.request.method}`];
    if (!pathMatches(one.request.url, other.request.url)) return [`${at} reaches another path`];
    if (one.response.status !== other.response.status)
      return [`${at} answers ${other.response.status}, recorded ${one.response.status}`];
    const failing = one.response.status >= 400;
    return differences(parsed(one.response.body), parsed(other.response.body), `${at} body`, failing);
  });
}
