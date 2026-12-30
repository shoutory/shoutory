import type { AiHostPort } from "@shoutory/core/ai/host-port";
import type { KeyProvider } from "@shoutory/core/keys";
import type { AiOptions } from "../../ai/options.js";

export interface AiRouteDeps {
  readonly ai: AiOptions;
  readonly hosts: AiHostPort;
  readonly keys: KeyProvider;
  readonly ipHmac: (address: string) => Buffer;
}
