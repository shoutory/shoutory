type Form = "raw" | "percent-encoded" | "hex" | "base64" | "JSON-escaped";

const ENCODERS: readonly [Form, (value: string) => string][] = [
  ["raw", (value) => value],
  ["percent-encoded", (value) => encodeURIComponent(value)],
  ["hex", (value) => Buffer.from(value).toString("hex")],
  ["base64", (value) => Buffer.from(value).toString("base64")],
  ["JSON-escaped", (value) => JSON.stringify(value).slice(1, -1)],
];

/** @public Read by the contract test, which knip does not follow. */
export function canaryForms(value: string): { form: Form; text: string }[] {
  return ENCODERS.map(([form, encode]) => ({ form, text: encode(value) }));
}

/**
 * The name and form of every canary found in the haystack; the value itself is never in the answer.
 * @public Read by the contract test, which knip does not follow.
 */
export function leaksIn(haystack: string, canaries: Readonly<Record<string, string>>): string[] {
  return Object.entries(canaries).flatMap(([name, value]) =>
    canaryForms(value)
      .filter(({ text }) => haystack.includes(text))
      .map(({ form }) => `${name} (${form})`),
  );
}

/**
 * The canaries found in every column of every row of the app and auth schemas, and in the log of the app and
 * worker. `run` is the stack's compose call, so this file reads no environment of its own.
 */
export function scanStack(
  canaries: Readonly<Record<string, string>>,
  run: (args: string[]) => string,
): { database: string[]; logs: string[] } {
  const dump = ["exec", "-T", "postgres", "pg_dump", "-U", "postgres", "-d", "shoutory", "--data-only"];
  return {
    database: leaksIn(run([...dump, "--schema=app", "--schema=auth"]), canaries),
    logs: leaksIn(run(["logs", "--no-color", "shoutory"]), canaries),
  };
}
