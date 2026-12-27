import { CliError, EXIT } from "../errors.js";

// The one place that reads the sign-in the environment names, for runs where nobody can log in.

export const KEY_VARIABLE = "SHOUTORY_API_KEY";
export const SERVER_VARIABLE = "SHOUTORY_SERVER";

export interface Named {
  readonly key?: string;
  readonly server?: string;
}

export function environmentOf(env: Readonly<Record<string, string | undefined>>): Named {
  const key = env[KEY_VARIABLE]?.trim();
  const server = env[SERVER_VARIABLE]?.trim();
  // The value is never repeated: it may be a secret typed into the wrong variable.
  if (key && !/^shy_\S+$/.test(key)) {
    throw new CliError(EXIT.usage, `${KEY_VARIABLE} holds something that is not an API key`);
  }
  return { ...(key ? { key } : {}), ...(server ? { server } : {}) };
}

/** The environment a program this one starts is given: everything but the key. */
export function withoutKey(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  // Windows names variables without regard to case.
  return Object.fromEntries(Object.entries(env).filter(([name]) => name.toUpperCase() !== KEY_VARIABLE));
}
