import { randomInt } from "node:crypto";
import { oauthDeviceAuthorization } from "@better-auth/oauth-provider";
import type { BetterAuthPlugin } from "better-auth";

// RFC 8628 6.1: consonants only, so a code is easy to type and spells no word.
const USER_CODE_CHARACTERS = "BCDFGHJKLMNPQRSTVWXZ";
const USER_CODE_LENGTH = 8;

const generateUserCode = (): string =>
  Array.from({ length: USER_CODE_LENGTH }, () =>
    USER_CODE_CHARACTERS.charAt(randomInt(USER_CODE_CHARACTERS.length)),
  ).join("");

interface InProcessCall {
  readonly headers: Headers;
  readonly asResponse: true;
}

/**
 * The plugin's endpoints we call in process. Their own types name a package we do not depend on, so the plugin is
 * passed to the library without them and they are declared here.
 */
export interface DeviceApi {
  deviceCode(
    input: InProcessCall & { body: { client_id: string; scope: string; resource: string } },
  ): Promise<Response>;
  /** Claims a pending code for the signed-in person who asks first. */
  deviceVerify(input: InProcessCall & { query: { user_code: string } }): Promise<Response>;
  deviceApprove(input: InProcessCall & { body: { userCode: string } }): Promise<Response>;
  deviceDeny(input: InProcessCall & { body: { userCode: string } }): Promise<Response>;
}

export const deviceApi = (api: object): DeviceApi => api as DeviceApi;

/** The device grant (RFC 8628) for the command line; our own routes call its endpoints in process. */
export function devicePlugin(publicOrigin: string): Omit<BetterAuthPlugin, "endpoints"> {
  const plugin = oauthDeviceAuthorization({
    expiresIn: "30m",
    interval: "5s",
    verificationUri: `${publicOrigin}/device`,
    generateUserCode,
  });
  // The library drops a field its schema does not name, so the requester's address and the row's age are named here.
  const fields = plugin.schema?.deviceCode?.fields as Record<string, unknown> | undefined;
  if (fields) {
    fields.requestAddress = { type: "string", required: false };
    fields.createdAt = { type: "date", required: false };
  }
  return plugin;
}
