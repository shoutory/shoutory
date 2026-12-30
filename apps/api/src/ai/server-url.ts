import { EgressError } from "@shoutory/provider-sdk/egress/errors";
import { Refusal } from "../errors/refusal.js";
import { checkServerUrl } from "./egress.js";
import type { AiOptions } from "./options.js";

export interface ServerAddress {
  readonly scheme: "http" | "https";
  readonly host: string;
  readonly port: number;
  readonly basePath: string;
}

const notAllowed = () =>
  new Refusal("validation_failed", "this address is not allowed", {
    details: { reason: "address_not_allowed" },
  });

/** The address as it was typed, when it is one a key may be sent to: no user name, query or fragment. */
function parsed(input: string): URL {
  if (/[?#]/.test(input) || !URL.canParse(input)) throw notAllowed();
  const url = new URL(input);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw notAllowed();
  return url;
}

/** The entry to store for a typed address, refused here when no call could ever reach it. */
export function serverAddress(ai: AiOptions, input: string): ServerAddress {
  const url = parsed(input);
  const basePath = url.pathname.replace(/\/+$/, "");
  if (basePath.length > 200 || url.hostname.length > 253) throw notAllowed();
  try {
    checkServerUrl(ai, url);
  } catch (error) {
    if (!(error instanceof EgressError)) throw error;
    throw notAllowed();
  }
  const scheme = url.protocol === "http:" ? "http" : "https";
  return { scheme, host: url.hostname, port: Number(url.port || (scheme === "http" ? 80 : 443)), basePath };
}

/** The address of a stored entry as a person reads it; a default port is left out. */
export const shownServerUrl = (at: {
  scheme: string;
  host: string;
  port: number;
  base_path: string;
}): string => `${new URL(`${at.scheme}://${at.host}:${at.port}`).origin}${at.base_path}`;
